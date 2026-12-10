/**
 * Feeds the user's follow, mute and relay lists to the push manager (`updateLists`): the
 * gateway applies "people I follow" and public mutes only from lists a client gives it, and
 * the SDK reads no relays for them. lumilumi passes what it already loads (and what it
 * publishes); the SDK keeps the newest and sends only what the gateway uses and lacks.
 *
 * No Svelte or app store here (tested alone); `./listSync` connects it to lumilumi's stores.
 */
import type { NostrPush } from "@nostr-push/sdk/manager/core";
import type * as Nostr from "nostr-typedef";

/** The kinds lumilumi feeds: follows, public mutes, relay list. */
export const FED_KINDS = [3, 10000, 10002] as const;

/** localStorage key of the auto-sync choice (device setting, not synced with kind 30078). */
export const AUTO_SYNC_KEY = "lumiPushListSync";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Automatic feeding is on unless the user turned it off on this device. */
export const readAutoSync = (storage: StorageLike | undefined): boolean => {
  try {
    return storage?.getItem(AUTO_SYNC_KEY) !== "off";
  } catch {
    return true;
  }
};

export const writeAutoSync = (
  storage: StorageLike | undefined,
  on: boolean,
): void => {
  try {
    storage?.setItem(AUTO_SYNC_KEY, on ? "on" : "off");
  } catch {
    // Not stored: the choice holds for this page only.
  }
};

const isListEvent = (e: unknown): e is Nostr.Event =>
  !!e &&
  typeof e === "object" &&
  typeof (e as Nostr.Event).id === "string" &&
  typeof (e as Nostr.Event).pubkey === "string" &&
  typeof (e as Nostr.Event).created_at === "number" &&
  (FED_KINDS as readonly number[]).includes((e as Nostr.Event).kind);

/** `a` replaces `b`: newer, or as old with the lower id (the gateway's rule). */
const replaces = (a: Nostr.Event, b: Nostr.Event): boolean =>
  a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

export interface ListFeederOptions {
  /** The account lists are fed for (lumilumi's login); others are ignored. */
  account: () => string | null | undefined;
  /** Whether automatic feeding is on (read at every offer). */
  auto: () => boolean;
}

export class ListFeeder {
  readonly #push: Pick<NostrPush, "updateLists">;
  readonly #opts: ListFeederOptions;
  /** The newest event given to the SDK, per `pubkey:kind`. */
  readonly #fed = new Map<string, Nostr.Event>();

  constructor(
    push: Pick<NostrPush, "updateLists">,
    opts: ListFeederOptions,
  ) {
    this.#push = push;
    this.#opts = opts;
  }

  /**
   * A list as lumilumi loaded or published it (automatic path): given to the SDK when auto
   * sync is on, it is the account's, and newer than the last one given for its kind.
   * `true`: given.
   */
  offer(event: unknown): boolean {
    if (!this.#opts.auto()) {
      return false;
    }
    const e = this.#pick(event);
    if (!e) {
      return false;
    }
    const key = `${e.pubkey}:${e.kind}`;
    const fed = this.#fed.get(key);
    if (fed && !replaces(e, fed)) {
      return false;
    }
    this.#fed.set(key, e);
    void this.#send([e]);
    return true;
  }

  /**
   * The "Sync now" path: the newest of `events` per kind, given to the SDK even with auto
   * sync off and even when given before (the SDK sends only what the gateway lacks).
   * Resolves to the SDK's outcome, or `undefined` when there was nothing to give.
   */
  async sync(
    events: unknown[],
  ): Promise<Awaited<ReturnType<NostrPush["updateLists"]>> | undefined> {
    const newest = new Map<number, Nostr.Event>();
    for (const event of events) {
      const e = this.#pick(event);
      const cur = e && newest.get(e.kind);
      if (e && (!cur || replaces(e, cur))) {
        newest.set(e.kind, e);
      }
    }
    if (newest.size === 0) {
      return undefined;
    }
    for (const e of newest.values()) {
      const key = `${e.pubkey}:${e.kind}`;
      const fed = this.#fed.get(key);
      if (!fed || replaces(e, fed)) {
        this.#fed.set(key, e);
      }
    }
    return this.#send([...newest.values()]);
  }

  #pick(event: unknown): Nostr.Event | undefined {
    const account = this.#opts.account();
    return account && isListEvent(event) && event.pubkey === account
      ? event
      : undefined;
  }

  async #send(events: Nostr.Event[]) {
    try {
      // A copy: nostr-tools caches its verification on the object.
      return await this.#push.updateLists(events.map((e) => ({ ...e })));
    } catch {
      // A forged or malformed event (TypeError): nothing kept or sent.
      console.warn("push: a list was refused");
      return undefined;
    }
  }
}
