/**
 * Messages the nostr-push Service Worker module posts to windows. Kept free of SDK imports
 * so other listeners (the `/post` share target) can filter them cheaply.
 */
export const PUSH_MESSAGE_PREFIX = "nostr-push:";
export const PUSH_MESSAGE_CLICK = "nostr-push:click";
export const PUSH_MESSAGE_SYNC = "nostr-push:sync";
export const PUSH_MESSAGE_ENDPOINT_CHANGED = "nostr-push:endpoint-changed";

/** `true` for any `nostr-push:*` message (never shared content). */
export const isNostrPushMessage = (data: unknown): boolean =>
  typeof data === "object" &&
  data !== null &&
  typeof (data as { type?: unknown }).type === "string" &&
  (data as { type: string }).type.startsWith(PUSH_MESSAGE_PREFIX);
