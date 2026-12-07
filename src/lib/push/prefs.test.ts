import type { Settings } from "@nostr-push/sdk";
import { describe, expect, it } from "vitest";
import {
  adoptSettings,
  advertisedOnly,
  categoryChange,
  loadPushPrefs,
  PUSH_PREFS_KEY,
  publicCategories,
  savePushPrefs,
  toggleCategory,
} from "./prefs";
import { MemoryStorage } from "./testing";

const settings = (preferences: Partial<Settings["preferences"]>): Settings =>
  ({
    id: "sub1",
    generation: 3,
    preferences: {
      categories: ["reply"],
      from: "all",
      mutes: {},
      public_mute_list: true,
      ...preferences,
    },
  }) as Settings;

describe("local prefs", () => {
  it("round-trips", () => {
    const s = new MemoryStorage();
    const p = {
      enabled: true,
      gateway: "https://gw.example.com",
      account: "a".repeat(64),
      sub: "sub1",
      endpoint: "https://push.example.net/1",
      vapidPublicKey: "key",
      categories: ["reply", "dm"],
      epoch: 2,
      attention: "repair" as const,
      categoriesPending: true as const,
    };
    savePushPrefs(s, p);
    expect(loadPushPrefs(s)).toEqual(p);
  });

  it("drops malformed data", () => {
    const s = new MemoryStorage();
    expect(loadPushPrefs(s)).toEqual({ enabled: false });
    s.setItem(PUSH_PREFS_KEY, "{not json");
    expect(loadPushPrefs(s)).toEqual({ enabled: false });
    s.setItem(
      PUSH_PREFS_KEY,
      JSON.stringify({
        enabled: "yes",
        sub: 1,
        categories: [1],
        gateway: "g",
        categoriesPending: "yes",
      }),
    );
    expect(loadPushPrefs(s)).toEqual({ enabled: false, gateway: "g" });
  });
});

describe("categories", () => {
  it("lists non-dm categories in advertised order", () => {
    expect(publicCategories(["dm", "reply", "zap"])).toEqual(["reply", "zap"]);
  });

  it("toggles without duplicates", () => {
    expect(toggleCategory(["reply"], "reply", true)).toEqual(["reply"]);
    expect(toggleCategory(["reply"], "zap", true)).toEqual(["reply", "zap"]);
    expect(toggleCategory(["reply", "zap"], "reply", false)).toEqual(["zap"]);
  });

  it("keeps only advertised categories", () => {
    expect(advertisedOnly(["reply", "dm", "zap"], ["reply", "zap"])).toEqual([
      "reply",
      "zap",
    ]);
  });

  it("an edit sends the whole preferences object with new categories", () => {
    const cur = settings({
      from: { reaction: "follows" },
      mutes: { pubkeys: ["b".repeat(64)] },
      public_mute_list: false,
    });
    expect(categoryChange(cur, ["reply", "dm"])).toEqual({
      preferences: {
        categories: ["reply", "dm"],
        from: { reaction: "follows" },
        mutes: { pubkeys: ["b".repeat(64)] },
        public_mute_list: false,
      },
    });
  });

  it("no change, no PATCH", () => {
    const cur = settings({ categories: ["reply", "zap"] });
    expect(categoryChange(cur, ["zap", "reply"])).toBeUndefined();
  });

  it("adopts the gateway's settings", () => {
    expect(
      adoptSettings({ enabled: true, categories: ["zap"] }, settings({})),
    ).toEqual({ enabled: true, sub: "sub1", categories: ["reply"] });
  });
});
