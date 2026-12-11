/**
 * Connects lumilumi's own list data to the push manager (`./lists`): the follow list and the
 * relay list from the query cache (`["naddr", "<kind>:<pubkey>:"]`, filled from localStorage
 * and the relays at load, and set when lumilumi publishes a follow), the mute list from the
 * `mutes` store (localStorage, the mute sync and lumilumi's own mute edits). No relay reads
 * except the "Sync now" button. The private tags of the mute list go to `setPrivateMutes`
 * once the user opted in (`./privateMutes`). Loaded with the manager (lazily).
 */
import type { NostrPush } from "@nostr-push/sdk/manager/core";
import { latestEach, type EventPacket } from "rx-nostr";
import { pipe } from "rxjs";
import { get } from "svelte/store";
import { lumiSetting } from "#lib/stores/globalRunes.svelte.ts";
import { mutes, queryClient } from "#lib/stores/stores.ts";
import { usePromiseReq } from "#lib/func/nostr.ts";
import {
  FED_KINDS,
  ListFeeder,
  readAutoSync,
  writeAutoSync,
} from "./lists";
import {
  type Decrypter,
  type OptInResult,
  PrivateMuteFeeder,
  type PrivateMuteResult,
  type PrivateMuteView,
} from "./privateMutes";

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

const storage = (): Storage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

const loginAccount = (): string | undefined => {
  const pubkey = lumiSetting.value?.pubkey;
  return pubkey && HEX_PUBKEY.test(pubkey) ? pubkey : undefined;
};

/** `3:<pubkey>:` / `10002:<pubkey>:` of the query cache: the cached list's kind. */
const cachedKind = (key: readonly unknown[]): number | undefined => {
  if (key[0] !== "naddr" || typeof key[1] !== "string") {
    return undefined;
  }
  const m = /^(3|10002):([0-9a-f]{64}):$/.exec(key[1]);
  return m ? Number(m[1]) : undefined;
};

let feeder: ListFeeder | undefined;
let privateFeeder: PrivateMuteFeeder | undefined;

/** lumilumi's signer (nostr-login's `window.nostr`), for decrypting the mute list. */
const signer = (): Decrypter | undefined =>
  typeof window === "undefined"
    ? undefined
    : ((window as { nostr?: Decrypter }).nostr ?? undefined);

/** What lumilumi has now: the account's follow, relay and mute lists. */
const loaded = (account: string): unknown[] => [
  queryClient.getQueryData<EventPacket>(["naddr", `3:${account}:`])?.event,
  queryClient.getQueryData<EventPacket>(["naddr", `10002:${account}:`])
    ?.event,
  get(mutes)?.event,
];

const offerLoaded = (): void => {
  const account = loginAccount();
  if (feeder && account) {
    for (const e of loaded(account)) {
      feeder.offer(e);
    }
  }
  void privateFeeder?.offer(get(mutes)?.event);
};

/**
 * Starts feeding the manager (once per page, from `./manager`): while the account's
 * notifications are on, what lumilumi has loaded, then every change of those stores. Nothing
 * while off (no verification work for users without push): turning on offers them.
 */
export const startListSync = (push: NostrPush): void => {
  if (feeder) {
    return;
  }
  const auto = () =>
    push.getSnapshot().status === "on" && readAutoSync(storage());
  feeder = new ListFeeder(push, { account: loginAccount, auto });
  privateFeeder = new PrivateMuteFeeder(push, {
    account: loginAccount,
    auto,
    signer,
    storage,
  });
  queryClient.getQueryCache().subscribe((e) => {
    if (e.type === "updated" && cachedKind(e.query.queryKey) !== undefined) {
      feeder?.offer((e.query.state.data as EventPacket | undefined)?.event);
    }
  });
  mutes.subscribe((m) => {
    feeder?.offer(m?.event);
    void privateFeeder?.offer(m?.event);
  });
  // Turned on, another account (on), private mutes opted in or stale at the gateway, or the
  // signer settled (silent: a private list may be decrypted now): its lists, as far as loaded.
  let seen = "";
  push.subscribe((s) => {
    const pm = s.privateMutes;
    const now = `${s.account ?? ""} ${s.status} ${pm?.on} ${pm?.stale} ${s.signer}`;
    if (now !== seen) {
      seen = now;
      // Another account: its own last update line.
      privateFeeder?.notify();
      offerLoaded();
    }
  });
  offerLoaded();
};

export const autoSyncOn = (): boolean => readAutoSync(storage());

/** The settings toggle; turning it on gives the SDK what lumilumi has loaded. */
export const setAutoSync = (on: boolean): void => {
  writeAutoSync(storage(), on);
  if (on) {
    offerLoaded();
  }
};

/** The account's newest lists of `kinds` on its relays, once (none without relays). */
const readLists = async (
  account: string,
  kinds: readonly number[],
): Promise<unknown[]> => {
  try {
    const read = await usePromiseReq(
      {
        filters: [{ kinds: [...kinds], authors: [account] }],
        operator: pipe(latestEach((p: EventPacket) => p.event.kind)),
      },
      undefined,
      4000,
    );
    return read.map((p) => p.event);
  } catch {
    return [];
  }
};

/**
 * "Sync now": reads the account's lists from its relays once (changes made in other clients
 * that lumilumi has not loaded), adds what lumilumi has, and gives the newest per kind to the
 * SDK, also with auto sync off. `undefined`: no list found (or not started, signed out).
 */
export const syncListsNow = async (): Promise<
  | {
      lists: Awaited<ReturnType<NostrPush["updateLists"]>> | undefined;
      /** The private mutes (`undefined`: not opted in, or no mute list). */
      privateMutes: PrivateMuteResult | undefined;
    }
  | undefined
> => {
  const account = loginAccount();
  if (!feeder || !privateFeeder || !account) {
    return undefined;
  }
  const events = [...(await readLists(account, FED_KINDS)), ...loaded(account)];
  const lists = await feeder.sync(events);
  return { lists, privateMutes: await privateFeeder.sync(events) };
};

/** The private mute feed's view (pending, last attempt) for the settings screen. */
export const watchPrivateMutes = (
  listener: (v: PrivateMuteView) => void,
): (() => void) => privateFeeder?.subscribe(listener) ?? (() => {});

/**
 * The opt-in toggle, after the user agreed to the statements: the private tags of the newest
 * mute list on the relays or in lumilumi (decrypted with the signer if needed). Off clears
 * them at the gateway.
 */
export const setPrivateMutesOn = async (
  on: boolean,
): Promise<OptInResult | Awaited<ReturnType<PrivateMuteFeeder["optOut"]>> | undefined> => {
  const feed = privateFeeder;
  const account = loginAccount();
  if (!feed || !account) {
    return undefined;
  }
  if (!on) {
    return feed.optOut();
  }
  const read = await readLists(account, [10000]);
  return feed.optIn([...read, get(mutes)?.event], account);
};
