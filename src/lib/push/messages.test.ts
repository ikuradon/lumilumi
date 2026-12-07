import { describe, expect, it } from "vitest";
import { isNostrPushMessage } from "./messages";

describe("isNostrPushMessage", () => {
  it("matches every nostr-push message", () => {
    for (const type of [
      "nostr-push:click",
      "nostr-push:sync",
      "nostr-push:endpoint-changed",
    ]) {
      expect(isNostrPushMessage({ type })).toBe(true);
    }
  });

  it("lets shared content and other messages through (/post share target)", () => {
    expect(
      isNostrPushMessage({ title: "t", text: "x", url: "u", media: null }),
    ).toBe(false);
    expect(isNostrPushMessage({ type: "SKIP_WAITING" })).toBe(false);
    expect(isNostrPushMessage(null)).toBe(false);
    expect(isNostrPushMessage("nostr-push:click")).toBe(false);
  });
});
