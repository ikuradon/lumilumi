/**
 * Notification taps: what lumilumi does with a click the push manager delivered. The manager
 * fetched and checked the event (approved relays only, signature, recipient); this module
 * only chooses the route. Everything that is not a verified event of the active account ends
 * on `/notifications`.
 */
import type { NotificationClick } from "@nostr-push/sdk/manager/core";
import { nip19 } from "nostr-tools";

export const NOTIFICATIONS_PATH = "/notifications";

export type TapToast = "other-account" | "failed";

/**
 * The read relays the account configured, the only relays a tapped event is fetched from
 * and accepted from: the custom relay list when `useRelaySet` is not `"0"`, otherwise the
 * account's kind:10002 (`r` tags without a marker or marked `read`). Relays taken from the
 * current URL (nevent/nprofile hints) or used for discovery are never included.
 */
export const configuredReadRelays = (
  setting: {
    useRelaySet?: string;
    relays?: readonly { url: string; read?: boolean }[];
  },
  kind10002?: { kind: number; tags: string[][] },
): string[] => {
  const urls =
    setting.useRelaySet !== "0"
      ? (setting.relays ?? []).filter((r) => r.read).map((r) => r.url)
      : kind10002?.kind === 10002
        ? kind10002.tags
            .filter(
              (t) =>
                t[0] === "r" &&
                typeof t[1] === "string" &&
                (t[2] === undefined || t[2] === "read"),
            )
            .map((t) => t[1])
        : [];
  return [...new Set(urls.filter((u) => /^wss?:\/\//.test(u)))];
};

/**
 * The approved relays for a tap of `account`: the configured read relays of lumilumi's
 * settings, and only while those settings are `account`'s (another account's are never
 * approved for it).
 */
export const accountReadRelays = (
  setting: {
    pubkey: string;
    useRelaySet?: string;
    relays?: readonly { url: string; read?: boolean }[];
  },
  account: string,
  kind10002Of: (pubkey: string) => { kind: number; tags: string[][] } | undefined,
): string[] =>
  setting.pubkey !== account
    ? []
    : configuredReadRelays(
        setting,
        setting.useRelaySet === "0" ? kind10002Of(account) : undefined,
      );

/**
 * Polls `read` until it gives relays (the app's settings and kind:10002 load after start-up)
 * or `timeoutMs` passed; then whatever it gives, possibly `[]` (the manager ends the tap with
 * `noRelays`).
 */
export const waitReadRelays = async (
  read: () => string[],
  timeoutMs: number,
  pollMs = 250,
): Promise<string[]> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const urls = read();
    if (urls.length > 0 || Date.now() >= deadline) {
      return urls;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
};

/** In-app path of a note; no relay hints (they would narrow the note page's relays). */
export const notePath = (id: string): string =>
  `/${nip19.neventEncode({ id })}`;

/** Where a delivered click leads, and the toast to show on the way. */
export const clickRoute = (
  click: NotificationClick,
): { path: string; toast?: TapToast } => {
  if (click.failure === "otherAccount") {
    return { path: NOTIFICATIONS_PATH, toast: "other-account" };
  }
  if (click.verified && click.target) {
    // The account may have changed after the check (computed at delivery).
    return click.forActiveAccount
      ? { path: notePath(click.target.id) }
      : { path: NOTIFICATIONS_PATH, toast: "other-account" };
  }
  if (
    click.failure === "noRelays" ||
    click.failure === "notFound" ||
    click.failure === "invalid"
  ) {
    return { path: NOTIFICATIONS_PATH, toast: "failed" };
  }
  return { path: NOTIFICATIONS_PATH };
};

/** `npub1abcd…wxyz` for a hex public key (shown on buttons, not for routing). */
export const shortNpub = (pubkey: string): string => {
  const npub = nip19.npubEncode(pubkey);
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`;
};
