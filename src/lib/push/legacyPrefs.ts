/**
 * One-time import of the push pilot's own prefs (`lumiPushPrefs` in localStorage) into the
 * push manager. Temporary: remove once every pilot user has opened a build with the manager.
 *
 * The registration itself needs no import: the manager derives `on` from the routing records
 * the pilot stored in IndexedDB. Only the categories of an account that is now `off` are
 * carried over (stored locally, nothing is sent). DM is never imported: it needs a fresh
 * consent.
 *
 * What the pilot left: `{enabled:true, gateway, account, sub, …, categories, epoch}` while
 * on (plus `attention` / `categoriesPending` after a failed step), and only
 * `{enabled:false, gateway, epoch}` after turning off. So in practice categories are
 * imported only for an enabled pilot registration whose records are gone. A pending choice
 * of an account that is `on` (`categoriesPending`) is not applied: it is dropped with the
 * prefs, and the gateway's stored categories are shown.
 */
import {
  isPublicCategory,
  type NostrPush,
} from "@nostr-push/sdk/manager/core";

export const LEGACY_PREFS_KEY = "lumiPushPrefs";

interface KeyValueStorage {
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

/**
 * Imports the categories of `state.account` once its state is known, while it is `off` with
 * nothing chosen in the manager yet; drops the old key once that succeeded, or when it was
 * for this account but there is nothing to import (or unreadable). A refused import keeps
 * the key for the next load. Returns what happened.
 */
export const importLegacyPrefs = async (
  push: Pick<NostrPush, "getSnapshot" | "setCategories">,
  storage: KeyValueStorage,
): Promise<"none" | "imported" | "dropped" | "later"> => {
  const raw = storage.getItem(LEGACY_PREFS_KEY);
  if (raw === null) {
    return "none";
  }
  const { account, status, desired } = push.getSnapshot();
  if (typeof account !== "string" || status === "loading") {
    return "later";
  }
  let prefs: { account?: unknown; categories?: unknown };
  try {
    prefs = JSON.parse(raw) ?? {};
  } catch {
    prefs = {};
  }
  if (typeof prefs.account === "string" && prefs.account !== account) {
    return "later"; // another account's pilot prefs
  }
  if (status === "off" && desired === null && Array.isArray(prefs.categories)) {
    const categories = [
      ...new Set(prefs.categories.filter(isPublicCategory)),
    ];
    const result = await push.setCategories(categories);
    if (!result.ok) {
      return "later";
    }
    storage.removeItem(LEGACY_PREFS_KEY);
    return "imported";
  }
  storage.removeItem(LEGACY_PREFS_KEY);
  return "dropped";
};
