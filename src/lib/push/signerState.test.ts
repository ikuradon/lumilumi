import { describe, expect, it } from "vitest";
import {
  liveSignerPubkey,
  markNostrLoginReady,
  signerLiveFor,
  trackNostrLoginAuth,
} from "./signerState";

const nlAuth = (detail: unknown) =>
  new CustomEvent("nlAuth", { detail }) as Event;

describe("signer state", () => {
  it("a remembered account is not live until nostr-login authenticates it", async () => {
    const pk = "a".repeat(64);
    expect(await signerLiveFor(pk, 10)).toBe(false);
    markNostrLoginReady();
    expect(await signerLiveFor(pk)).toBe(false);
    trackNostrLoginAuth(nlAuth({ type: "login", pubkey: pk, method: "local" }));
    expect(liveSignerPubkey()).toBe(pk);
    expect(await signerLiveFor(pk)).toBe(true);
    expect(await signerLiveFor("b".repeat(64))).toBe(false);
    trackNostrLoginAuth(nlAuth({ type: "logout" }));
    expect(await signerLiveFor(pk)).toBe(false);
  });
});
