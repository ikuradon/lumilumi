/**
 * Notification taps (C4). A cold tap opens `/#nostr-push-tap=<id>`: the fragment is removed,
 * the stored routing is taken from IndexedDB and handled. A warm tap arrives as a
 * `nostr-push:click` message with the routing. Before anything is opened in the app, the
 * event is fetched by id from the user's read relays and checked (`checkTappedEvent`).
 * Everything else, and every failure, ends on `/notifications`.
 */
import {
  checkTappedEvent,
  type NostrEvent,
  type RecordStore,
  type StoredTap,
  takeNotificationTap,
  tapIdFromHash,
} from "@nostr-push/sdk";
import { nip19 } from "nostr-tools";

export type TapRouting = Omit<StoredTap, "shownAt">;

export const NOTIFICATIONS_PATH = "/notifications";

export type TapToast = "other-account" | "failed";

export interface TapDeps {
  /** The logged-in account (`lumiSetting.value.pubkey`). */
  currentPubkey: () => string;
  /** The user's read relays, once known (empty after a timeout). */
  readRelays: () => Promise<string[]>;
  /** Fetches an event by id from these relays, with the relay it came from. */
  fetchEvent: (
    id: string,
    relays: string[],
  ) => Promise<{ event: NostrEvent; from: string } | undefined>;
  goto: (path: string) => unknown;
  toast: (kind: TapToast) => void;
  log?: (message: string, detail?: unknown) => void;
}

const lastETag = (event: NostrEvent): string | undefined => {
  const tags = event.tags.filter(
    (t) =>
      t[0] === "e" && typeof t[1] === "string" && /^[0-9a-f]{64}$/.test(t[1]),
  );
  return tags[tags.length - 1]?.[1];
};

/**
 * Where a checked event leads: replies and mentions open the event itself; reactions,
 * reposts and zaps open the note they refer to (last `e` tag); anything else: none.
 */
export const tapTargetId = (
  event: NostrEvent,
  category: string | undefined,
): string | undefined => {
  switch (category) {
    case "reply":
    case "mention":
      return event.id;
    case "reaction":
    case "repost":
    case "zap":
      return lastETag(event);
    default:
      return undefined;
  }
};

/** In-app path of a note; no relay hints (they would narrow the note page's relays). */
export const notePath = (id: string): string =>
  `/${nip19.neventEncode({ id })}`;

/** Handles one tap and returns the path it navigated to. */
export const routeTap = async (
  routing: TapRouting,
  deps: TapDeps,
): Promise<string> => {
  const fallback = async (toast?: TapToast, why?: string) => {
    if (toast) {
      deps.toast(toast);
    }
    if (why) {
      deps.log?.(`push: tap opened notifications (${why})`);
    }
    await deps.goto(NOTIFICATIONS_PATH);
    return NOTIFICATIONS_PATH;
  };
  if (
    routing.type !== "event" ||
    !routing.id ||
    !routing.to ||
    routing.category === "dm"
  ) {
    return fallback();
  }
  // Wait for the app's settings and relays first (the account is empty before that).
  const relays = await deps.readRelays();
  if (routing.to !== deps.currentPubkey()) {
    return fallback("other-account");
  }
  if (relays.length === 0) {
    return fallback("failed", "no read relays");
  }
  let fetched: Awaited<ReturnType<TapDeps["fetchEvent"]>>;
  try {
    fetched = await deps.fetchEvent(routing.id, relays);
  } catch (e) {
    deps.log?.("push: tapped event fetch failed", e);
    fetched = undefined;
  }
  if (!fetched) {
    return fallback("failed", "event not found");
  }
  const check = checkTappedEvent(routing, fetched.event, {
    fetchedFrom: fetched.from,
    approvedRelays: relays,
  });
  if (!check.ok) {
    return fallback("failed", `check: ${check.reason}`);
  }
  const target = tapTargetId(fetched.event, routing.category);
  if (!target) {
    return fallback();
  }
  const path = notePath(target);
  await deps.goto(path);
  return path;
};

/**
 * Cold tap: `hash` is `location.hash`. Returns `false` (and does nothing) without a tap id.
 * The fragment is removed before anything else.
 */
export const handleColdTap = async (
  hash: string,
  store: RecordStore,
  stripFragment: () => unknown,
  deps: TapDeps,
): Promise<string | false> => {
  const id = tapIdFromHash(hash);
  if (!id) {
    return false;
  }
  await stripFragment();
  let tap: StoredTap | undefined;
  try {
    tap = await takeNotificationTap(store, id);
  } catch (e) {
    deps.log?.("push: tap record unavailable", e);
  }
  if (!tap) {
    await deps.goto(NOTIFICATIONS_PATH);
    return NOTIFICATIONS_PATH;
  }
  return routeTap(tap, deps);
};

/** Warm tap: the routing came with the message; its stored copy is dropped. */
export const handleWarmTap = async (
  routing: TapRouting,
  store: RecordStore,
  deps: TapDeps,
): Promise<string> => {
  if (routing.tap) {
    try {
      await takeNotificationTap(store, routing.tap);
    } catch (e) {
      deps.log?.("push: tap record cleanup failed", e);
    }
  }
  return routeTap(routing, deps);
};
