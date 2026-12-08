/**
 * The SDK's fetcher contract on the rx-nostr fetcher as lumilumi wires it (`manager.ts`: the
 * app's rx-nostr instance, created with the options of `setRxNostr`), on the kit's relays.
 */
import { rxNostrFetcher } from "@nostr-push/sdk/rx-nostr";
import { eventFetcherContract } from "@nostr-push/sdk/testing";
import { verifier } from "@rx-nostr/crypto";
import { createRxNostr } from "rx-nostr";
import { describe, it } from "vitest";

describe("rxNostrFetcher on lumilumi's rx-nostr", () => {
  const cases = eventFetcherContract(
    (relays) => {
      const rxNostr = createRxNostr({
        verifier,
        connectionStrategy: "aggressive",
        authenticator: "auto",
        eoseTimeout: 10000,
        websocketCtor: relays.WebSocket as never,
      });
      return {
        fetcher: rxNostrFetcher(() => rxNostr),
        dispose: () => rxNostr.dispose(),
      };
    },
    // rx-nostr 3 raises its own error for a socket constructor that throws.
    { throwingSocket: false },
  );
  for (const c of cases) {
    it(c.name, c.run);
  }
});
