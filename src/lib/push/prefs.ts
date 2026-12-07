/**
 * Local Web Push (nostr-push) preferences of this browser.
 *
 * The gateway keeps the real settings; this is the client's own copy: which gateway and
 * account this device registered, the subscription it currently uses and the endpoint and
 * VAPID key it was registered with (to notice changes on start), plus the last adopted
 * categories (used for a foreground re-create).
 */
import type { Settings } from "@nostr-push/sdk";

export const PUSH_PREFS_KEY = "lumiPushPrefs";

export interface PushPrefs {
  /** The user turned notifications on (and has not turned them off). */
  enabled: boolean;
  /** Gateway origin (entered by hand, reduced to its origin). */
  gateway?: string;
  /** Account (hex pubkey) the subscription was created for. */
  account?: string;
  /** Current subscription id at the gateway. */
  sub?: string;
  /** Push endpoint registered with the gateway. */
  endpoint?: string;
  /** VAPID key the endpoint was subscribed with. */
  vapidPublicKey?: string;
  /** Last adopted categories (from the gateway's stored settings). */
  categories?: string[];
  /**
   * Bumped by every disable. An operation started under an older epoch never commits
   * (shared by all tabs through localStorage).
   */
  epoch?: number;
  /** Start-up upkeep needs a foreground action with the signer (re-create, NIP-98). */
  attention?: "repair";
  /**
   * `categories` are the user's choice but the gateway may not hold them (the subscription
   * was stored, the PATCH that sets them failed): Repair applies them.
   */
  categoriesPending?: true;
}

export const emptyPushPrefs = (): PushPrefs => ({ enabled: false });

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** Reads the prefs; anything malformed is dropped (never throws). */
export const loadPushPrefs = (storage: KeyValueStorage): PushPrefs => {
  let raw: unknown;
  try {
    raw = JSON.parse(storage.getItem(PUSH_PREFS_KEY) ?? "null");
  } catch {
    return emptyPushPrefs();
  }
  if (typeof raw !== "object" || raw === null) {
    return emptyPushPrefs();
  }
  const r = raw as Record<string, unknown>;
  const prefs: PushPrefs = { enabled: r.enabled === true };
  for (const k of [
    "gateway",
    "account",
    "sub",
    "endpoint",
    "vapidPublicKey",
  ] as const) {
    if (typeof r[k] === "string") {
      prefs[k] = r[k];
    }
  }
  if (isStringArray(r.categories)) {
    prefs.categories = r.categories;
  }
  if (typeof r.epoch === "number" && Number.isInteger(r.epoch)) {
    prefs.epoch = r.epoch;
  }
  if (r.attention === "repair") {
    prefs.attention = "repair";
  }
  if (r.categoriesPending === true) {
    prefs.categoriesPending = true;
  }
  return prefs;
};

export const savePushPrefs = (
  storage: KeyValueStorage,
  prefs: PushPrefs,
): void => {
  storage.setItem(PUSH_PREFS_KEY, JSON.stringify(prefs));
};

/** Categories other than `dm`, in the gateway's advertised order. */
export const publicCategories = (advertised: readonly string[]): string[] =>
  advertised.filter((c) => c !== "dm");

/** Returns `categories` with `category` switched on or off (no duplicates). */
export const toggleCategory = (
  categories: readonly string[],
  category: string,
  on: boolean,
): string[] => {
  const rest = categories.filter((c) => c !== category);
  return on ? [...rest, category] : rest;
};

/** Keeps only advertised categories (the gateway refuses unknown ones). */
export const advertisedOnly = (
  categories: readonly string[],
  advertised: readonly string[],
): string[] => categories.filter((c) => advertised.includes(c));

/**
 * The PATCH for a category edit: the stored `preferences` object is sent back whole with
 * only `categories` changed (a present `preferences` replaces the stored one, so `from`,
 * `mutes` and `public_mute_list` must be kept). `undefined` when nothing changes.
 */
export const categoryChange = (
  current: Settings,
  categories: readonly string[],
): { preferences: Settings["preferences"] } | undefined => {
  const now = [...current.preferences.categories].sort();
  const next = [...categories].sort();
  if (JSON.stringify(now) === JSON.stringify(next)) {
    return undefined;
  }
  return {
    preferences: {
      ...current.preferences,
      categories: [...categories] as Settings["preferences"]["categories"],
    },
  };
};

/** Local prefs after adopting the gateway's settings (after create, read or modify). */
export const adoptSettings = (
  prefs: PushPrefs,
  settings: Settings,
): PushPrefs => ({
  ...prefs,
  sub: settings.id,
  categories: [...settings.preferences.categories],
});

/** Window event after a background flow (start-up upkeep) changed the stored prefs. */
export const PUSH_PREFS_CHANGED = "lumilumi:push-prefs";
