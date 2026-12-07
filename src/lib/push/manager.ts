/**
 * lumilumi's push manager (`@nostr-push/sdk/manager`): one per page, created on first use and
 * imported lazily (only in the browser). The SDK keeps the registrations, the tabs and the
 * Service Worker in step; this module wires lumilumi's account, signer presence, relays and
 * routes into it.
 */
import {
  createNostrPush,
  type NostrPush,
} from "@nostr-push/sdk/manager/core";
import { rxNostrFetcher } from "@nostr-push/sdk/rx-nostr";
import { verifyEvent } from "nostr-tools/pure";
import type { EventPacket } from "rx-nostr";
import { get } from "svelte/store";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { t as _ } from "@konemono/svelte5-i18n";
import { addToast } from "#lib/components/Elements/Toast.svelte";
import { app, queryClient } from "#lib/stores/stores.ts";
import { lumiSetting } from "#lib/stores/globalRunes.svelte.ts";
import { getKind10002Key, STORAGE_KEYS } from "#lib/func/localStorageKeys.ts";
import { accountReadRelays, clickRoute, waitReadRelays } from "./tap";
import { importLegacyPrefs } from "./legacyPrefs";
import { nostrLoginPresence } from "./signerState";
import { accountOf } from "./account";

const RELAYS_TIMEOUT_MS = 8_000;

export const pushSupported = (): boolean =>
  typeof window !== "undefined" &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window &&
  "indexedDB" in window;

/** The account's kind:10002 as the app cached it (query cache, then localStorage). */
const cachedKind10002 = (
  pubkey: string,
): { kind: number; tags: string[][] } | undefined => {
  const packet = queryClient.getQueryData<EventPacket>([
    "naddr",
    `10002:${pubkey}:`,
  ]);
  if (packet?.event) {
    return packet.event;
  }
  try {
    const stored = JSON.parse(
      localStorage.getItem(getKind10002Key(pubkey)) ?? "null",
    );
    return stored?.pubkey === pubkey ? stored : undefined;
  } catch {
    return undefined;
  }
};

const create = (): NostrPush => {
  const push = createNostrPush({
    // The SDK passes the verifier a copy of each event (nostr-tools caches on the object).
    verifier: verifyEvent,
    presence: nostrLoginPresence(),
    relays: (account) =>
      waitReadRelays(
        () => accountReadRelays(lumiSetting.value, account, cachedKind10002),
        RELAYS_TIMEOUT_MS,
      ),
    fetcher: rxNostrFetcher(() => get(app)?.rxNostr),
    clearTapFragment: (url) =>
      goto(url, { state: page.state, shallow: true, replace: true }),
    // Loaded lazily: the root layout forwards messages and the cold tap.
    listen: { serviceWorkerMessages: false, coldTap: false },
    // A tap for another account than the (known) active one need not wait long: the
    // settings load at start-up.
    tapTimeouts: { account: 3_000 },
    log: (op, summary) => console.log(`push: ${op} ${summary}`),
  });
  push.onNotificationClick(async (click) => {
    const { path, toast } = clickRoute(click);
    // Codes only (never the event or the account).
    console.log(
      `push: tap ${click.source} ${click.type} ${click.failure ?? (click.target ? "target" : "none")}`,
    );
    if (toast) {
      addToast({
        data: {
          title: get(_)("push.tap.title"),
          description: get(_)(
            toast === "other-account"
              ? "push.tap.otherAccount"
              : "push.tap.failed",
          ),
          color: "bg-red-500",
        },
      });
    }
    await goto(path, click.source === "cold" ? { replace: true } : {});
  });
  let legacy: "idle" | "busy" | "done" = "idle";
  push.subscribe(() => {
    if (legacy !== "idle") {
      return;
    }
    legacy = "busy";
    importLegacyPrefs(push, localStorage).then(
      (r) => (legacy = r === "later" ? "idle" : "done"),
      () => (legacy = "idle"),
    );
  });
  return push;
};

let instance: NostrPush | undefined;

/** The page's manager (created on first use; browser only). */
export const pushManager = (): NostrPush => {
  instance ??= create();
  return instance;
};

let recheck: ReturnType<typeof setTimeout> | undefined;

/** Tells the manager lumilumi's account (`lumiSetting.value.pubkey`). */
export const syncPushAccount = (pubkey: string): void => {
  clearTimeout(recheck);
  const account = accountOf(
    pubkey,
    localStorage.getItem(STORAGE_KEYS.LUMI_SETTINGS),
  );
  if (account !== undefined) {
    void pushManager().setAccount(account);
  } else {
    // Settings still loading, or a sign-out whose (debounced) save has not landed yet:
    // checked again every second until determined (one timer at a time).
    recheck = setTimeout(
      () => syncPushAccount(lumiSetting.value.pubkey),
      1_000,
    );
  }
};

/**
 * Why push cannot work here: `installRequired` (iOS Safari outside the Home Screen) or
 * `unsupported`. `undefined` when it can.
 */
export const pushUnsupported = ():
  | "installRequired"
  | "unsupported"
  | undefined => {
  if (pushSupported()) {
    return undefined;
  }
  return typeof window !== "undefined" &&
    pushManager().getSnapshot().support === "installRequired"
    ? "installRequired"
    : "unsupported";
};

/** Starts the manager (prompt-free upkeep); idempotent, never throws. */
export const startPush = (): NostrPush | undefined => {
  if (!pushSupported()) {
    return undefined;
  }
  const push = pushManager();
  syncPushAccount(lumiSetting.value.pubkey);
  push.start().catch(() => console.warn("push: start failed"));
  return push;
};

/** Cold tap from `location.hash` (root layout, first navigation). */
export const handlePushColdTap = async (): Promise<void> => {
  await startPush()?.handleColdTap();
};

/** A message of the nostr-push Service Worker module. */
export const handlePushMessage = async (data: unknown): Promise<void> => {
  await startPush()?.handleMessage(data);
};
