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
import { CATEGORIES } from "@nostr-push/protocol";
import type {
  NostrPush,
  PublicCategory,
} from "@nostr-push/sdk/manager/core";

export const LEGACY_PREFS_KEY = "lumiPushPrefs";

interface KeyValueStorage {
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

const isPublic = (c: unknown): c is PublicCategory =>
  typeof c === "string" &&
  c !== "dm" &&
  (CATEGORIES as readonly string[]).includes(c);

/**
 * Imports the categories of `state.account` once its state is known; drops the old key
 * when it was for this account (or unreadable). Returns what happened.
 */
export const importLegacyPrefs = async (
  push: Pick<NostrPush, "getSnapshot" | "setCategories">,
  storage: KeyValueStorage,
): Promise<"none" | "imported" | "dropped" | "later"> => {
  const raw = storage.getItem(LEGACY_PREFS_KEY);
  if (raw === null) {
    return "none";
  }
  const { account, status } = push.getSnapshot();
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
  if (status === "off" && Array.isArray(prefs.categories)) {
    const categories = [...new Set(prefs.categories.filter(isPublic))];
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
