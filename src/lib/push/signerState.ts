/**
 * nostr-login signer presence for the push manager (`@nostr-push/sdk/nostr-login`, which
 * imports nothing). The root layout creates it before nostr-login `init`, so no `nlAuth`
 * event is missed, and calls `ready()` once `init` finished.
 */
import {
  type NostrLoginPresence,
  trackNostrLogin,
} from "@nostr-push/sdk/nostr-login";

let presence: NostrLoginPresence | undefined;

export const nostrLoginPresence = (): NostrLoginPresence => {
  // Interactive operations wait for nostr-login's init this long at most.
  presence ??= trackNostrLogin({ readyTimeoutMs: 10_000 });
  return presence;
};
