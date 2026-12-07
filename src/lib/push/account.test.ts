import { describe, expect, it } from "vitest";
import { accountOf } from "./account";

const hex = "ab".repeat(32);

describe("accountOf", () => {
  it("a hex pubkey is the account", () => {
    expect(accountOf(hex, null)).toBe(hex);
  });

  it("empty while saved settings with an account are not loaded yet: unknown", () => {
    expect(accountOf("", JSON.stringify({ pubkey: hex }))).toBeUndefined();
  });

  it("empty with no saved account: signed out", () => {
    expect(accountOf("", null)).toBeNull();
    expect(accountOf("", JSON.stringify({ pubkey: "" }))).toBeNull();
    expect(accountOf("", "{broken")).toBeNull();
  });

  it("anything but lowercase hex is no account (the manager takes hex only)", () => {
    expect(accountOf("npub1xyz", null)).toBeNull();
    expect(accountOf(hex.toUpperCase(), null)).toBeNull();
  });
});
