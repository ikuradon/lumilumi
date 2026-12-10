/**
 * lumilumi's push manager (`@nostr-push/sdk/manager`): one per page, imported lazily (only in
 * the browser, through `./lazy`). The SDK keeps the registrations, the tabs and the Service
 * Worker in step; this module wires lumilumi's signer presence, relays and routes into it.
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
import { getKind10002Key } from "#lib/func/localStorageKeys.ts";
import { accountReadRelays, clickRoute, waitReadRelays } from "./tap";
import { importLegacyPrefs } from "./legacyPrefs";
import { nostrLoginPresence } from "./signerState";
import { startListSync } from "./listSync";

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
    // Until lumilumi's settings give relays, or the manager gives up (tapTimeouts.relays).
    relays: (account, { signal }) =>
      waitReadRelays(
        () => accountReadRelays(lumiSetting.value, account, cachedKind10002),
        signal,
      ),
    fetcher: rxNostrFetcher(() => get(app)?.rxNostr),
    clearTapFragment: (url) =>
      goto(url, { state: page.state, shallow: true, replace: true }),
    // Loaded lazily: ./lazy forwards messages, the root layout the cold tap (router ready).
    listen: { serviceWorkerMessages: false, coldTap: false },
    // lumilumi's signed-out (`null`) is final (set once its settings loaded), so a tap of a
    // signed-out device need not wait the default 10 s (another account ends after 1 s).
    tapTimeouts: { account: 3_000 },
    // Codes only, also one line per tap (`tap warm event target`).
    log: (op, summary) => console.log(`push: ${op} ${summary}`),
  });
  // The user's follow, mute and relay lists, as lumilumi loads and changes them.
  startListSync(push);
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

/**
 * Sends taps to lumilumi's routes, once the router can navigate (`./lazy`): the manager keeps
 * the clicks that came before.
 */
export const routeClicks = (push: NostrPush): void => {
  push.onNotificationClick(async (click) => {
    const { path, toast } = clickRoute(click);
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
};

let instance: NostrPush | undefined;

/** The page's manager (created on first use); `undefined` where push cannot work. */
export const createPush = (): NostrPush | undefined => {
  if (!pushSupported()) {
    return undefined;
  }
  instance ??= create();
  return instance;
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
    (instance ??= create()).getSnapshot().support === "installRequired"
    ? "installRequired"
    : "unsupported";
};
