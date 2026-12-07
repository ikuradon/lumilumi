/**
 * Service Worker options for `installNostrPush`. A notification with a stored tap record
 * opens `/#nostr-push-tap=<id>` (the routing stays in IndexedDB); one without (test, wake,
 * activation, expiring, generic) opens the notifications page.
 */
import { TAP_PARAM } from "@nostr-push/sw";

export const pushClickUrl =
  (origin: string) =>
  (routing: { tap?: string }): string =>
    routing.tap
      ? new URL(`/#${TAP_PARAM}=${routing.tap}`, origin).href
      : new URL("/notifications", origin).href;
