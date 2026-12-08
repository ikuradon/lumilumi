/**
 * The part of lumilumi's push code in the first bundle: it forwards the nostr-push Service
 * Worker's messages from page load on and loads the manager (`./manager`, imported lazily)
 * when one arrives, when a tap opened the page or when the layout starts it. Imports nothing
 * heavy.
 */
import type { NostrPush } from "@nostr-push/sdk/manager/core";
import { isNostrPushMessage } from "@nostr-push/sw/messages";

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/** lumilumi's account as the manager takes it; `undefined` until its settings loaded. */
let account: string | null | undefined;
let push: NostrPush | undefined;
let loading: Promise<NostrPush | undefined> | undefined;

// Until the manager is loaded, messages wait here; the first one loads it.
const early: unknown[] = [];
let forward = (data: unknown): void => {
  early.push(data);
  void loadPush();
};

/**
 * Listens to the Service Worker before the app mounts (hooks.client): the browser queues
 * its messages only until `DOMContentLoaded` or `startMessages()`, so a listener added
 * later loses the ones that came before.
 */
export const listenPushMessages = (): void => {
  const sw = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  if (!sw) {
    return;
  }
  sw.addEventListener("message", (e) => {
    if (isNostrPushMessage(e.data)) {
      forward(e.data);
    }
  });
  sw.startMessages();
};

/**
 * The page's manager, created and started on the first call (the same one for every
 * caller); `undefined` where push cannot work.
 */
export const loadPush = (): Promise<NostrPush | undefined> => {
  loading ??= import("./manager")
    .then((m) => {
      const created = m.createPush();
      if (created) {
        push = created;
        void created.setAccount(account);
        // Handled once start() was called, not when it ended: its upkeep can wait for the
        // Web Lock and the network, and a tap needs no gateway (lumilumi passes its relays).
        void created.start().catch(() => console.warn("push: start failed"));
        forward = (data) => void created.handleMessage(data);
        for (const data of early.splice(0)) {
          forward(data);
        }
      }
      return created;
    })
    .catch(() => {
      // The chunk could not be loaded: the next call tries again.
      console.warn("push: load failed");
      loading = undefined;
      return undefined;
    });
  return loading;
};

/**
 * lumilumi's account (`lumiSetting.value.pubkey`), also while the manager is not loaded:
 * `undefined` while the settings are not loaded yet, `""` (signed out) or anything but a
 * hex pubkey is no account.
 */
export const followPushAccount = (pubkey: string | undefined): void => {
  account = pubkey === undefined ? undefined : HEX_PUBKEY.test(pubkey) ? pubkey : null;
  void push?.setAccount(account);
};
