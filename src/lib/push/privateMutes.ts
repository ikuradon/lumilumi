/**
 * Feeds the accounts the user mutes privately (the encrypted content of their kind 10000,
 * which is how lumilumi writes mutes) to the push manager (`setPrivateMutes`), after the user
 * opted in: the SDK encrypts them to the gateway, whose operator can then read them.
 *
 * Signer prompts are kept to what is needed: lumilumi decrypts every mute list it stores and
 * encrypts every one it publishes (`./privateMuteCache` keeps those tags), and the content
 * last sent is recorded per account and gateway (a digest, in localStorage), so a reload or a
 * change of the public tags only does not decrypt again. A content lumilumi has not decrypted
 * in this page is decrypted automatically only with a signer that signs without UI;
 * otherwise it waits for "Sync now" (`pending`).
 *
 * No Svelte or app store here (tested alone); `./listSync` connects it to lumilumi's stores.
 */
import type {
  FailOutcome,
  NostrPush,
  Outcome,
  PushSettings,
} from "@nostr-push/sdk/manager/core";
import type * as Nostr from "nostr-typedef";
import { knownPrivateTags, rememberPrivateTags } from "./privateMuteCache";

/** The decrypt methods of the signer (NIP-07 `window.nostr` has this shape). */
export interface Decrypter {
  nip44?: { decrypt(pubkey: string, content: string): Promise<string> };
  nip04?: { decrypt(pubkey: string, content: string): Promise<string> };
}

/** localStorage key of the content last sent (digest per account and gateway). */
export const SENT_KEY = "lumiPushPrivateMutes";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

interface SentRecord {
  account: string;
  gateway: string;
  digest: string;
  /** The list sent (`created_at`, `id`); an older one is never sent after it. */
  createdAt?: number;
  id?: string;
}

/**
 * The private tags of the user's own kind 10000 (NIP-44, or NIP-04 with `?iv=`, as lumilumi
 * writes and reads them): `[]` when it has none, `undefined` when they cannot be read (then
 * nothing may be sent: an empty list would clear the private mutes at the gateway).
 * `prompt: false` uses only what lumilumi decrypted in this page.
 */
export const privateTags = async (
  signer: Decrypter | undefined,
  list: Nostr.Event,
  prompt = true,
): Promise<string[][] | undefined> => {
  if (!list.content) {
    return [];
  }
  const known = knownPrivateTags(list.content);
  if (known || !prompt || !signer) {
    return known;
  }
  try {
    // Called as methods: a class-based signer needs its `this`.
    const text = list.content.includes("?iv=")
      ? await signer.nip04?.decrypt(list.pubkey, list.content)
      : await signer.nip44?.decrypt(list.pubkey, list.content);
    const tags: unknown = text === undefined ? undefined : JSON.parse(text);
    if (!Array.isArray(tags)) {
      return undefined;
    }
    rememberPrivateTags(list.content, tags);
    return knownPrivateTags(list.content);
  } catch {
    return undefined;
  }
};

const digestOf = async (content: string): Promise<string> => {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(content),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
};

const isMuteList = (e: unknown): e is Nostr.Event =>
  !!e &&
  typeof e === "object" &&
  (e as Nostr.Event).kind === 10000 &&
  typeof (e as Nostr.Event).id === "string" &&
  typeof (e as Nostr.Event).pubkey === "string" &&
  typeof (e as Nostr.Event).content === "string" &&
  typeof (e as Nostr.Event).created_at === "number";

/** `a` replaces `b`: newer, or as old with the lower id. */
const replaces = (a: Nostr.Event, b: Nostr.Event): boolean =>
  a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

/** The last attempt to send the private mutes (this page). */
export type PrivateMuteResult =
  | { at: number; result: "sent" }
  | { at: number; result: "unchanged" }
  | { at: number; result: "decryptFailed" }
  | { at: number; result: "failed"; outcome: FailOutcome };

export interface PrivateMuteView {
  /** A newer private list needs the signer to decrypt it: "Sync now" sends it. */
  pending: boolean;
  last: PrivateMuteResult | null;
}

export interface PrivateMuteFeederOptions {
  /** The account lists are fed for (lumilumi's login); others are ignored. */
  account: () => string | null | undefined;
  /** Whether automatic feeding is on (read at every offer). */
  auto: () => boolean;
  /** The signer that decrypts the account's mute list (`window.nostr`). */
  signer: () => Decrypter | undefined;
  storage: () => StorageLike | undefined;
  now?: () => number;
}

type Push = Pick<NostrPush, "setPrivateMutes" | "getSnapshot">;

export class PrivateMuteFeeder {
  readonly #push: Push;
  readonly #opts: PrivateMuteFeederOptions;
  /** The newest kind 10000 seen per account. */
  readonly #newest = new Map<string, Nostr.Event>();
  #view: PrivateMuteView = { pending: false, last: null };
  readonly #listeners = new Set<(v: PrivateMuteView) => void>();
  /** One send at a time (a decrypt prompt must not be asked twice for the same list). */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(push: Push, opts: PrivateMuteFeederOptions) {
    this.#push = push;
    this.#opts = opts;
  }

  get view(): PrivateMuteView {
    return this.#view;
  }

  /** Called at once and on every change; returns the unsubscribe. */
  subscribe(listener: (v: PrivateMuteView) => void): () => void {
    this.#listeners.add(listener);
    listener(this.#view);
    return () => this.#listeners.delete(listener);
  }

  /**
   * A mute list as lumilumi loaded or published it, or the manager's state changed (no
   * event: the newest seen). Sent when auto sync is on, the account opted in and the gateway
   * lacks its private tags; decrypted here only with a silent signer.
   */
  offer(event?: unknown): Promise<void> {
    const e = event === undefined ? this.#current() : this.#track(event);
    if (!e || !this.#opts.auto()) {
      return Promise.resolve();
    }
    return this.#enqueue(async () => {
      await this.#apply(e, this.#push.getSnapshot().signer === "silent");
    });
  }

  /**
   * "Sync now": the newest of `events` (and what was seen before), decrypted with the signer
   * if needed, also with auto sync off. `undefined`: not opted in, or no mute list.
   */
  sync(events: unknown[]): Promise<PrivateMuteResult | undefined> {
    for (const e of events) {
      this.#track(e);
    }
    const e = this.#current();
    if (!e || !this.#push.getSnapshot().privateMutes?.on) {
      return Promise.resolve(undefined);
    }
    return this.#enqueue(() => this.#apply(e, true));
  }

  /**
   * The settings toggle, after the user agreed to the statements: opts in with the private
   * tags of the newest mute list (none: an empty list). A list that cannot be decrypted opts
   * nothing in (`decryptFailed`).
   */
  optIn(
    list?: unknown,
  ): Promise<Outcome<PushSettings | null> | { decryptFailed: true }> {
    if (list !== undefined) {
      this.#track(list);
    }
    return this.#enqueue(async () => {
      const e = this.#current();
      const tags = e ? await privateTags(this.#opts.signer(), e) : [];
      if (tags === undefined) {
        this.#set({ last: { at: this.#now(), result: "decryptFailed" } });
        return { decryptFailed: true as const };
      }
      const out = await this.#push.setPrivateMutes(tags, {
        operatorReads: true,
      });
      await this.#done(e, out);
      return out;
    });
  }

  /** Opts out: the gateway clears the list (`clearing` until that succeeded). */
  optOut(): Promise<Outcome<PushSettings | null>> {
    return this.#enqueue(async () => {
      this.#forget();
      this.#set({ pending: false });
      return this.#push.setPrivateMutes(null);
    });
  }

  #now(): number {
    return this.#opts.now?.() ?? Date.now();
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #set(patch: Partial<PrivateMuteView>): void {
    this.#view = { ...this.#view, ...patch };
    for (const l of this.#listeners) {
      l(this.#view);
    }
  }

  /** Keeps `event` when it is the account's newest mute list; returns it then. */
  #track(event: unknown): Nostr.Event | undefined {
    const account = this.#opts.account();
    if (!account || !isMuteList(event) || event.pubkey !== account) {
      return undefined;
    }
    const cur = this.#newest.get(account);
    if (cur && !replaces(event, cur)) {
      return cur.id === event.id ? cur : undefined;
    }
    this.#newest.set(account, event);
    return event;
  }

  #current(): Nostr.Event | undefined {
    const account = this.#opts.account();
    return account ? this.#newest.get(account) : undefined;
  }

  /** Where the content last sent is recorded (`undefined`: no account or gateway). */
  #where(): { account: string; gateway: string } | undefined {
    const s = this.#push.getSnapshot();
    const account = this.#opts.account();
    const gateway = s.gateway?.origin ?? s.deviceGateway;
    return account && gateway && s.account === account
      ? { account, gateway }
      : undefined;
  }

  #read(): SentRecord | undefined {
    try {
      const r = JSON.parse(
        this.#opts.storage()?.getItem(SENT_KEY) ?? "null",
      ) as SentRecord | null;
      return r && typeof r.digest === "string" ? r : undefined;
    } catch {
      return undefined;
    }
  }

  #forget(): void {
    try {
      this.#opts.storage()?.removeItem(SENT_KEY);
    } catch {
      // Not stored: the next change decrypts once more.
    }
  }

  async #apply(e: Nostr.Event, prompt: boolean): Promise<PrivateMuteResult> {
    const st = this.#push.getSnapshot().privateMutes;
    const where = this.#where();
    if (!st?.on || !where || e !== this.#current()) {
      return { at: this.#now(), result: "unchanged" };
    }
    const digest = await digestOf(e.content);
    const sent = this.#read();
    const here =
      sent?.account === where.account && sent.gateway === where.gateway;
    // An older list than the one sent (e.g. lumilumi's stored list after "Sync now" sent a
    // newer one from the relays): never sent over it.
    if (
      here &&
      sent.id !== undefined &&
      sent.createdAt !== undefined &&
      sent.id !== e.id &&
      (sent.createdAt > e.created_at ||
        (sent.createdAt === e.created_at && sent.id < e.id))
    ) {
      this.#set({ pending: false });
      return { at: this.#now(), result: "unchanged" };
    }
    if (!st.stale && here && sent.digest === digest) {
      this.#set({ pending: false });
      return { at: this.#now(), result: "unchanged" };
    }
    const tags = await privateTags(this.#opts.signer(), e, prompt);
    if (tags === undefined) {
      if (!prompt && e.content) {
        // Needs the signer: not without the user ("Sync now").
        this.#set({ pending: true });
        return { at: this.#now(), result: "unchanged" };
      }
      const last = { at: this.#now(), result: "decryptFailed" as const };
      this.#set({ last });
      return last;
    }
    const out = await this.#push.setPrivateMutes(tags);
    return this.#done(e, out);
  }

  /** Records a send: the content's digest when it reached the gateway (or was there). */
  async #done(
    e: Nostr.Event | undefined,
    out: Outcome<PushSettings | null>,
  ): Promise<PrivateMuteResult> {
    const at = this.#now();
    if (!out.ok) {
      const last = { at, result: "failed" as const, outcome: out };
      this.#set({ last });
      return last;
    }
    const where = this.#where();
    if (where) {
      try {
        this.#opts.storage()?.setItem(
          SENT_KEY,
          JSON.stringify({
            ...where,
            digest: await digestOf(e?.content ?? ""),
            ...(e ? { createdAt: e.created_at, id: e.id } : {}),
          } satisfies SentRecord),
        );
      } catch {
        // Not stored: the next load decrypts once more.
      }
    }
    const last = {
      at,
      result: out.value === null ? ("unchanged" as const) : ("sent" as const),
    };
    this.#set({ pending: false, last });
    return last;
  }
}
