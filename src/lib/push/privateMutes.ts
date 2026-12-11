/**
 * Feeds the accounts the user mutes privately (the encrypted content of their kind 10000,
 * which is how lumilumi writes mutes) to the push manager (`setPrivateMutes`), after the user
 * opted in: the SDK encrypts them to the gateway, whose operator can then read them.
 *
 * Signer prompts are kept to what is needed: lumilumi decrypts every mute list it stores
 * (`./privateMuteCache` keeps those tags), and per account and gateway the newest list sent
 * and the digest of its content are recorded (localStorage, shared by the tabs), so a reload,
 * an older list (another tab's, or lumilumi's stored one after "Sync now" sent a newer one)
 * or a change of the public tags only does not decrypt or send again. A content lumilumi has
 * not decrypted in this page is decrypted automatically only with a signer that signs without
 * UI; otherwise it waits for "Sync now" (`pending`). A failed automatic send is not retried
 * for the same list ("Sync now", a new list or a reload do).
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

/** localStorage key: per `account gateway`, the newest list sent and its content's digest. */
export const SENT_KEY = "lumiPushPrivateMutes";

/** A decrypt prompt nobody answers gives up after this long (nothing is sent then). */
export const DECRYPT_TIMEOUT_MS = 60_000;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

interface SentRecord {
  /** The newest list a tab of this device started to send (`created_at`, `id`). */
  createdAt: number;
  id: string;
  /** Its content's digest, once the gateway took it. */
  digest?: string;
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
  timeoutMs = DECRYPT_TIMEOUT_MS,
): Promise<string[][] | undefined> => {
  if (!list.content) {
    return [];
  }
  const known = knownPrivateTags(list.content);
  if (known || !prompt || !signer) {
    return known;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Called as methods: a class-based signer needs its `this`.
    const decrypt = list.content.includes("?iv=")
      ? signer.nip04?.decrypt(list.pubkey, list.content)
      : signer.nip44?.decrypt(list.pubkey, list.content);
    const text = await Promise.race([
      decrypt,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    const tags: unknown = text === undefined ? undefined : JSON.parse(text);
    if (!Array.isArray(tags)) {
      return undefined;
    }
    rememberPrivateTags(list.content, tags);
    return knownPrivateTags(list.content);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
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

type Ref = { created_at: number; id: string };

/** `a` replaces `b`: newer, or as old with the lower id. */
const replaces = (a: Ref, b: Ref): boolean =>
  a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

/** The last attempt to send the private mutes (this page). */
export type PrivateMuteResult =
  | { at: number; result: "sent" }
  | { at: number; result: "unchanged" }
  | { at: number; result: "decryptFailed" }
  | { at: number; result: "failed"; outcome: FailOutcome };

export interface PrivateMuteView {
  /** The account this view is about. */
  account: string | undefined;
  /** A newer private list needs the signer to decrypt it: "Sync now" sends it. */
  pending: boolean;
  last: PrivateMuteResult | null;
}

/** What the opt-in did. */
export type OptInResult =
  | { ok: true; noList: boolean }
  | { ok: false; decryptFailed: true }
  | FailOutcome;

export interface PrivateMuteFeederOptions {
  /** The account lists are fed for (lumilumi's login); others are ignored. */
  account: () => string | null | undefined;
  /** Whether automatic feeding is on (read at every offer). */
  auto: () => boolean;
  /** The signer that decrypts the account's mute list (`window.nostr`). */
  signer: () => Decrypter | undefined;
  storage: () => StorageLike | undefined;
  now?: () => number;
  decryptTimeoutMs?: number;
}

type Push = Pick<NostrPush, "setPrivateMutes" | "getSnapshot">;

const changed = (): FailOutcome => ({
  ok: false,
  reason: "accountMismatch",
  action: "none",
});

export class PrivateMuteFeeder {
  readonly #push: Push;
  readonly #opts: PrivateMuteFeederOptions;
  /** The newest kind 10000 seen per account. */
  readonly #newest = new Map<string, Nostr.Event>();
  readonly #views = new Map<string, PrivateMuteView>();
  readonly #listeners = new Set<(v: PrivateMuteView) => void>();
  /** Lists whose send failed in this page: not retried automatically. */
  readonly #failed = new Set<string>();
  /** One send at a time (a decrypt prompt must not be asked twice for the same list). */
  #queue: Promise<unknown> = Promise.resolve();
  /** Bumped by an opt-out: a send that started before it is dropped. */
  #gen = 0;

  constructor(push: Push, opts: PrivateMuteFeederOptions) {
    this.#push = push;
    this.#opts = opts;
  }

  /** The view of the current account. */
  get view(): PrivateMuteView {
    const account = this.#opts.account() ?? undefined;
    return (
      (account && this.#views.get(account)) || {
        account,
        pending: false,
        last: null,
      }
    );
  }

  /** Tells the listeners the current account's view (e.g. after an account switch). */
  notify(): void {
    const view = this.view;
    for (const l of this.#listeners) {
      l(view);
    }
  }

  /** Called at once and on every change; returns the unsubscribe. */
  subscribe(listener: (v: PrivateMuteView) => void): () => void {
    this.#listeners.add(listener);
    listener(this.view);
    return () => this.#listeners.delete(listener);
  }

  /**
   * A mute list as lumilumi loaded or published it, or the manager's state changed: the
   * newest list seen is sent when auto sync is on, the account opted in and the gateway lacks
   * it; decrypted here only with a silent signer.
   */
  offer(event?: unknown): Promise<void> {
    this.#track(event);
    const account = this.#opts.account();
    const e = account ? this.#newest.get(account) : undefined;
    if (!account || !e || !this.#opts.auto() || this.#failed.has(e.id)) {
      return Promise.resolve();
    }
    return this.#enqueue(async () => {
      await this.#apply(
        account,
        e,
        this.#push.getSnapshot().signer === "silent",
        true,
      );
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
    const account = this.#opts.account();
    const e = account ? this.#newest.get(account) : undefined;
    if (!account || !e || !this.#push.getSnapshot().privateMutes?.on) {
      return Promise.resolve(undefined);
    }
    return this.#enqueue(() => this.#apply(account, e, true, false));
  }

  /**
   * The settings toggle, after the user agreed to the statements: opts the account that is
   * logged in now in, with the private tags of the newest of `lists` and those seen before
   * (none: an empty list, `noList`). A list that cannot be decrypted opts nothing in.
   * `expected`: the account the user agreed for (when the call comes after an await).
   */
  optIn(lists: unknown[] = [], expected?: string): Promise<OptInResult> {
    const account = this.#opts.account();
    if (!account || (expected !== undefined && expected !== account)) {
      return Promise.resolve(changed());
    }
    for (const l of lists) {
      this.#track(l);
    }
    return this.#enqueue(async (): Promise<OptInResult> => {
      const gen = this.#gen;
      const e = this.#newest.get(account);
      const tags = e
        ? await privateTags(
            this.#opts.signer(),
            e,
            true,
            this.#opts.decryptTimeoutMs,
          )
        : [];
      if (tags === undefined) {
        this.#set(account, {
          last: { at: this.#now(), result: "decryptFailed" },
        });
        return { ok: false, decryptFailed: true };
      }
      const where = this.#where(account);
      // The account (or an opt-out) changed meanwhile: its consent is not this account's.
      if (gen !== this.#gen || !where) {
        return changed();
      }
      if (e) {
        this.#write(where, { createdAt: e.created_at, id: e.id });
      }
      const out = await this.#push.setPrivateMutes(tags, {
        operatorReads: true,
      });
      await this.#done(account, e, out);
      return out.ok ? { ok: true, noList: !e } : out;
    });
  }

  /**
   * Opts out: the gateway clears the list (`clearing` until that succeeded). Not queued
   * behind a decrypt prompt; a send that started before is dropped.
   */
  optOut(): Promise<Outcome<PushSettings | null>> {
    this.#gen++;
    const account = this.#opts.account();
    if (account) {
      this.#set(account, { pending: false });
    }
    return this.#push.setPrivateMutes(null);
  }

  #now(): number {
    return this.#opts.now?.() ?? Date.now();
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #set(account: string, patch: Partial<PrivateMuteView>): void {
    const cur = this.#views.get(account) ?? {
      account,
      pending: false,
      last: null,
    };
    this.#views.set(account, { ...cur, ...patch });
    const view = this.view;
    for (const l of this.#listeners) {
      l(view);
    }
  }

  /** Keeps `event` when it is the account's newest mute list. */
  #track(event: unknown): void {
    const account = this.#opts.account();
    if (!account || !isMuteList(event) || event.pubkey !== account) {
      return;
    }
    const cur = this.#newest.get(account);
    if (!cur || replaces(event, cur)) {
      this.#newest.set(account, event);
    }
  }

  /**
   * The record's key while `account` is lumilumi's and the manager's account and the device
   * has a gateway (`undefined` otherwise: nothing may be sent).
   */
  #where(account: string): string | undefined {
    const s = this.#push.getSnapshot();
    const gateway = s.gateway?.origin ?? s.deviceGateway;
    return gateway && this.#opts.account() === account && s.account === account
      ? `${account} ${gateway}`
      : undefined;
  }

  #records(): Record<string, SentRecord> {
    try {
      const r: unknown = JSON.parse(
        this.#opts.storage()?.getItem(SENT_KEY) ?? "null",
      );
      return r && typeof r === "object" && !Array.isArray(r)
        ? (r as Record<string, SentRecord>)
        : {};
    } catch {
      return {};
    }
  }

  #read(where: string): SentRecord | undefined {
    const r = this.#records()[where];
    return r && typeof r.id === "string" && typeof r.createdAt === "number"
      ? r
      : undefined;
  }

  #write(where: string, rec: SentRecord): void {
    try {
      this.#opts
        .storage()
        ?.setItem(SENT_KEY, JSON.stringify({ ...this.#records(), [where]: rec }));
    } catch {
      // Not stored: the next change decrypts once more.
    }
  }

  /** A newer list than `e` was sent (or is being sent) from this device. */
  #older(where: string, e: Nostr.Event): boolean {
    const rec = this.#read(where);
    return (
      !!rec &&
      rec.id !== e.id &&
      replaces({ created_at: rec.createdAt, id: rec.id }, e)
    );
  }

  async #apply(
    account: string,
    e: Nostr.Event,
    prompt: boolean,
    auto: boolean,
  ): Promise<PrivateMuteResult> {
    const unchanged = { at: this.#now(), result: "unchanged" as const };
    const gen = this.#gen;
    const st = this.#push.getSnapshot().privateMutes;
    const where = this.#where(account);
    if (
      !st?.on ||
      !where ||
      e !== this.#newest.get(account) ||
      // Failed while this one waited (e.g. queued by the `stale` the failed send set).
      (auto && this.#failed.has(e.id))
    ) {
      return unchanged;
    }
    // An older list than one sent from this device (another tab's, or lumilumi's stored one
    // after "Sync now" sent a newer one): never sent over it, also while `stale`.
    if (this.#older(where, e)) {
      this.#set(account, { pending: false });
      return unchanged;
    }
    const digest = await digestOf(e.content);
    const rec = this.#read(where);
    if (!st.stale && rec?.digest === digest) {
      if (rec.id !== e.id) {
        this.#write(where, { createdAt: e.created_at, id: e.id, digest });
      }
      this.#set(account, { pending: false });
      return unchanged;
    }
    const tags = await privateTags(
      this.#opts.signer(),
      e,
      prompt,
      this.#opts.decryptTimeoutMs,
    );
    if (tags === undefined) {
      if (!prompt && e.content) {
        // Needs the signer: not without the user ("Sync now").
        this.#set(account, { pending: true });
        return unchanged;
      }
      if (auto) {
        this.#failed.add(e.id);
      }
      const last = { at: this.#now(), result: "decryptFailed" as const };
      this.#set(account, { last });
      return last;
    }
    // Checked again right before the send (no await in between): still this account, not
    // opted out, still the newest list, and no tab started a newer one meanwhile.
    if (
      gen !== this.#gen ||
      this.#where(account) !== where ||
      e !== this.#newest.get(account) ||
      this.#older(where, e)
    ) {
      return unchanged;
    }
    this.#write(where, { createdAt: e.created_at, id: e.id });
    const out = await this.#push.setPrivateMutes(tags);
    return this.#done(account, e, out);
  }

  /** Records a send: the content's digest when it reached the gateway (or was there). */
  async #done(
    account: string,
    e: Nostr.Event | undefined,
    out: Outcome<PushSettings | null>,
  ): Promise<PrivateMuteResult> {
    const at = this.#now();
    if (!out.ok) {
      // Also a failed opt-in: the next automatic offer must not ask again at once (not when
      // only the account changed meanwhile: back on it, the list is sent again).
      if (e && out.reason !== "accountMismatch" && out.reason !== "cancelled") {
        this.#failed.add(e.id);
      }
      const last = { at, result: "failed" as const, outcome: out };
      this.#set(account, { last });
      return last;
    }
    if (e) {
      this.#failed.delete(e.id);
    }
    const digest = await digestOf(e?.content ?? "");
    const where = this.#where(account);
    const rec = where ? this.#read(where) : undefined;
    // Only while no tab started a newer list meanwhile (no await from the read to the write).
    if (where && (!e || !rec || rec.id === e.id)) {
      this.#write(where, {
        createdAt: e?.created_at ?? 0,
        id: e?.id ?? "",
        digest,
      });
    }
    const last = {
      at,
      result: out.value === null ? ("unchanged" as const) : ("sent" as const),
    };
    this.#set(account, { pending: false, last });
    return last;
  }
}
