/**
 * Browser wiring of the nostr-push flows: IndexedDB store, NIP-07 signer (nostr-login's
 * `window.nostr` through rx-nostr), Service Worker push manager, rx-nostr relays. Imported
 * lazily (only in the browser).
 */
import {
  IndexedDbRecordStore,
  NostrPushClient,
  type NostrEvent,
  type RecordStore,
} from "@nostr-push/sdk";
import { rxNostrSigner } from "@nostr-push/sdk/rx-nostr";
import { createRxBackwardReq, type EventPacket, nip07Signer } from "rx-nostr";
import { filter, firstValueFrom, take, timeout } from "rxjs";
import { get } from "svelte/store";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { t as _ } from "@konemono/svelte5-i18n";
import { addToast } from "#lib/components/Elements/Toast.svelte";
import { app, queryClient } from "#lib/stores/stores.ts";
import { lumiSetting } from "#lib/stores/globalRunes.svelte.ts";
import { getKind10002Key } from "#lib/func/localStorageKeys.ts";
import {
  localLock,
  type PushEnv,
  type PushLock,
  type PushManagerLike,
  runStartupUpkeep,
  safeError,
  withTimeout,
} from "./registration";
import {
  configuredReadRelays,
  handleColdTap,
  handleWarmTap,
  type TapDeps,
  type TapRouting,
} from "./tap";
import { PUSH_PREFS_CHANGED } from "./prefs";
import { PUSH_MESSAGE_CLICK, PUSH_MESSAGE_ENDPOINT_CHANGED } from "./messages";

const SW_READY_TIMEOUT_MS = 10_000;
const RELAYS_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 8_000;

let store: RecordStore | undefined;
export const pushStore = (): RecordStore => {
  store ??= new IndexedDbRecordStore();
  return store;
};

/** Logs an operation name and a safe summary only (never bodies or error objects). */
const log = (message: string, error?: string) =>
  console.warn(error ? `${message}: ${error}` : message);

const LOCK_NAME = "lumilumi-nostr-push";
const fallbackLock = localLock();
/** Web Locks (shared by every tab of this origin), else an in-page lock. */
const pushLock: PushLock = (fn) =>
  typeof navigator !== "undefined" && navigator.locks
    ? navigator.locks.request(LOCK_NAME, fn)
    : fallbackLock(fn);

export const pushSupported = (): boolean =>
  typeof window !== "undefined" &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window &&
  "indexedDB" in window;

export const pushEnv = (): PushEnv => ({
  store: pushStore(),
  storage: localStorage,
  client: (gateway, signer) =>
    new NostrPushClient({
      gateway,
      store: pushStore(),
      signer: signer ?? rxNostrSigner(nip07Signer()),
    }),
  pushManager: async (): Promise<PushManagerLike> => {
    if (!("serviceWorker" in navigator)) {
      throw new Error("no service worker");
    }
    const reg = await withTimeout(
      navigator.serviceWorker.ready,
      SW_READY_TIMEOUT_MS,
    );
    return reg.pushManager as unknown as PushManagerLike;
  },
  permission: () =>
    typeof Notification === "undefined"
      ? "unsupported"
      : Notification.permission,
  lock: pushLock,
  log,
});

let upkeepRunning = false;

/** Start-up upkeep (bearer only, no signer). Never throws, never prompts. */
export const startPushUpkeep = async (): Promise<void> => {
  if (!pushSupported() || upkeepRunning) {
    return;
  }
  upkeepRunning = true;
  try {
    const result = await runStartupUpkeep(pushEnv(), {
      currentPubkey: lumiSetting.value.pubkey,
    });
    console.log(`push: start-up upkeep ${result.outcome}`);
    // An open settings page re-reads the prefs (for example the Repair notice).
    window.dispatchEvent(new Event(PUSH_PREFS_CHANGED));
  } catch (e) {
    log("push: start-up upkeep failed", safeError(e));
  } finally {
    upkeepRunning = false;
  }
};

const RELAYS_POLL_MS = 250;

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

const accountReadRelays = (): string[] => {
  const setting = lumiSetting.value;
  if (!setting.pubkey) {
    return [];
  }
  return configuredReadRelays(
    setting,
    setting.useRelaySet === "0" ? cachedKind10002(setting.pubkey) : undefined,
  );
};

/**
 * Waits for the account's configured read relays (settings loaded, kind:10002 cached).
 * Never the app's current default relays: they can come from the URL (relay hints).
 */
const waitReadRelays = async (): Promise<string[]> => {
  const deadline = Date.now() + RELAYS_TIMEOUT_MS;
  for (;;) {
    const urls = accountReadRelays();
    if (urls.length > 0 || Date.now() >= deadline) {
      return urls;
    }
    await new Promise((r) => setTimeout(r, RELAYS_POLL_MS));
  }
};

const fetchEvent = async (
  id: string,
  relays: string[],
): Promise<{ event: NostrEvent; from: string } | undefined> => {
  const rxNostr = get(app)?.rxNostr;
  if (!rxNostr) {
    return undefined;
  }
  const req = createRxBackwardReq();
  const found = firstValueFrom(
    rxNostr.use(req, { on: { relays } }).pipe(
      filter((p) => p.event.id === id),
      take(1),
      timeout(FETCH_TIMEOUT_MS),
    ),
    { defaultValue: undefined },
  ).catch(() => undefined);
  req.emit({ ids: [id], limit: 1 });
  req.over();
  const packet = await found;
  return packet
    ? { event: packet.event as NostrEvent, from: packet.from }
    : undefined;
};

const tapDeps = (cold: boolean): TapDeps => ({
  currentPubkey: () => lumiSetting.value.pubkey,
  readRelays: waitReadRelays,
  fetchEvent,
  goto: (path) => goto(path, cold ? { replace: true } : {}),
  toast: (kind) =>
    addToast({
      data: {
        title: get(_)("push.tap.title"),
        description: get(_)(
          kind === "other-account"
            ? "push.tap.otherAccount"
            : "push.tap.failed",
        ),
        color: "bg-red-500",
      },
    }),
  log,
});

/** Cold tap from `location.hash` (root layout, first navigation). */
export const handlePushColdTap = async (): Promise<void> => {
  if (!pushSupported()) {
    return;
  }
  try {
    await handleColdTap(
      location.hash,
      pushStore(),
      () => {
        const url = new URL(location.href);
        url.hash = "";
        return goto(url, { state: page.state, shallow: true, replace: true });
      },
      tapDeps(true),
    );
  } catch (e) {
    log("push: cold tap failed", safeError(e));
  }
};

/** Messages from the nostr-push Service Worker module. */
export const handlePushMessage = async (data: {
  type: string;
  notification?: unknown;
}): Promise<void> => {
  try {
    if (data.type === PUSH_MESSAGE_CLICK && data.notification) {
      await handleWarmTap(
        data.notification as TapRouting,
        pushStore(),
        tapDeps(false),
      );
    } else if (data.type === PUSH_MESSAGE_ENDPOINT_CHANGED) {
      await startPushUpkeep();
    }
    // `nostr-push:sync`: the notifications page fetches from relays when opened; no-op.
  } catch (e) {
    log("push: message handling failed", safeError(e));
  }
};
