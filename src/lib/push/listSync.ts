/**
 * Connects lumilumi's own list data to the push manager (`./lists`): the follow list and the
 * relay list from the query cache (`["naddr", "<kind>:<pubkey>:"]`, filled from localStorage
 * and the relays at load, and set when lumilumi publishes a follow), the mute list from the
 * `mutes` store (localStorage, the mute sync and lumilumi's own mute edits). No relay reads
 * except the "Sync now" button. Loaded with the manager (lazily).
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
  feeder = new ListFeeder(push, {
    account: loginAccount,
    auto: () =>
      push.getSnapshot().status === "on" && readAutoSync(storage()),
  });
  queryClient.getQueryCache().subscribe((e) => {
    if (e.type === "updated" && cachedKind(e.query.queryKey) !== undefined) {
      feeder?.offer((e.query.state.data as EventPacket | undefined)?.event);
    }
  });
  mutes.subscribe((m) => feeder?.offer(m?.event));
  // Turned on, or another account (on): its lists, as far as loaded.
  let seen = "";
  push.subscribe((s) => {
    const now = `${s.account ?? ""} ${s.status}`;
    if (now !== seen) {
      seen = now;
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

/**
 * "Sync now": reads the account's lists from its relays once (changes made in other clients
 * that lumilumi has not loaded), adds what lumilumi has, and gives the newest per kind to the
 * SDK, also with auto sync off. `undefined`: no list found (or not started, signed out).
 */
export const syncListsNow = async (): Promise<
  Awaited<ReturnType<NostrPush["updateLists"]>> | undefined
> => {
  const account = loginAccount();
  if (!feeder || !account) {
    return undefined;
  }
  let read: EventPacket[] = [];
  try {
    read = await usePromiseReq(
      {
        filters: [{ kinds: [...FED_KINDS], authors: [account] }],
        operator: pipe(latestEach((p: EventPacket) => p.event.kind)),
      },
      undefined,
      4000,
    );
  } catch {
    // No relays: what lumilumi has loaded.
  }
  return feeder.sync([...read.map((p) => p.event), ...loaded(account)]);
};
