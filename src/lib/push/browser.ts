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
import { createRxBackwardReq, nip07Signer } from "rx-nostr";
import { filter, firstValueFrom, take, timeout } from "rxjs";
import { get } from "svelte/store";
import { goto, replaceState } from "$app/navigation";
import { page } from "$app/state";
import { t as _ } from "@konemono/svelte5-i18n";
import { addToast } from "#lib/components/Elements/Toast.svelte";
import { app, defaultRelays } from "#lib/stores/stores.ts";
import { lumiSetting } from "#lib/stores/globalRunes.svelte.ts";
import {
  type PushEnv,
  type PushManagerLike,
  runStartupUpkeep,
  withTimeout,
} from "./registration";
import {
  handleColdTap,
  handleWarmTap,
  type TapDeps,
  type TapRouting,
} from "./tap";
import { PUSH_MESSAGE_CLICK, PUSH_MESSAGE_ENDPOINT_CHANGED } from "./messages";

const SW_READY_TIMEOUT_MS = 10_000;
const RELAYS_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 8_000;

let store: RecordStore | undefined;
export const pushStore = (): RecordStore => {
  store ??= new IndexedDbRecordStore();
  return store;
};

const log = (message: string, error?: unknown) =>
  console.warn(message, error ?? "");

export const pushSupported = (): boolean =>
  typeof window !== "undefined" &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window &&
  "indexedDB" in window;

export const pushEnv = (): PushEnv => ({
  store: pushStore(),
  storage: localStorage,
  client: (gateway) =>
    new NostrPushClient({
      gateway,
      store: pushStore(),
      signer: rxNostrSigner(nip07Signer()),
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
  log,
});

/**
 * The account of the session nostr-login restored, read from its own storage. `undefined`
 * when logged out: asking `window.nostr` then would open the login screen.
 */
export const nostrLoginSessionPubkey = (): string | undefined => {
  try {
    const info = JSON.parse(
      localStorage.getItem("__nostrlogin_nip46") ?? "null",
    );
    return typeof info?.pubkey === "string" ? info.pubkey : undefined;
  } catch {
    return undefined;
  }
};

let upkeepRunning = false;

/** Start-up upkeep (after nostr-login init). Never throws, never prompts. */
export const startPushUpkeep = async (): Promise<void> => {
  if (!pushSupported() || upkeepRunning) {
    return;
  }
  upkeepRunning = true;
  try {
    const result = await runStartupUpkeep(pushEnv(), {
      currentPubkey: lumiSetting.value.pubkey,
      sessionPubkey: nostrLoginSessionPubkey,
    });
    console.log("push: start-up upkeep", result);
  } catch (e) {
    log("push: start-up upkeep failed", e);
  } finally {
    upkeepRunning = false;
  }
};

const readRelayUrls = (): string[] =>
  Object.values(get(defaultRelays) ?? {})
    .filter((r) => r.read)
    .map((r) => r.url);

/** Waits for the app's read relays (set once settings and relays are loaded). */
const waitReadRelays = (): Promise<string[]> =>
  new Promise((resolve) => {
    const now = readRelayUrls();
    if (now.length > 0) {
      resolve(now);
      return;
    }
    let done = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (urls: string[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      queueMicrotask(() => unsubscribe?.());
      resolve(urls);
    };
    const timer = setTimeout(() => finish([]), RELAYS_TIMEOUT_MS);
    unsubscribe = defaultRelays.subscribe(() => {
      const urls = readRelayUrls();
      if (urls.length > 0) {
        finish(urls);
      }
    });
  });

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
  goto: (path) => goto(path, cold ? { replaceState: true } : {}),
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
        return replaceState(url, page.state);
      },
      tapDeps(true),
    );
  } catch (e) {
    log("push: cold tap failed", e);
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
    log("push: message handling failed", e);
  }
};
