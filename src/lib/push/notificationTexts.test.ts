import { DEFAULT_TEXTS } from "@nostr-push/sw";
import { describe, expect, it } from "vitest";
import { notificationTexts } from "./notificationTexts";

describe("notificationTexts", () => {
  it("uses Japanese for ja locales and English otherwise", () => {
    expect(notificationTexts("ja-JP").categoryTitles.reply).toBe(
      "新しいリプライ",
    );
    expect(notificationTexts("ja").testTitle).toBe("テスト通知");
    expect(notificationTexts("en-US").categoryTitles.reply).toBe("New reply");
    expect(notificationTexts("fr").genericTitle).toBe("New notification");
  });

  it("covers every text and category of the worker module", () => {
    for (const lang of ["ja", "en"]) {
      const t = notificationTexts(lang);
      expect(Object.keys(t).sort()).toEqual(Object.keys(DEFAULT_TEXTS).sort());
      expect(Object.keys(t.categoryTitles).sort()).toEqual(
        Object.keys(DEFAULT_TEXTS.categoryTitles).sort(),
      );
    }
  });

  it("wake body with a count", () => {
    expect(notificationTexts("en").wakeBody(3)).toBe("3 new notifications");
    expect(notificationTexts("ja").wakeBody(3)).toBe("3 件の新しい通知");
    expect(notificationTexts("en").wakeBody(undefined)).toBe(
      "Open the app to see them.",
    );
  });
});

describe("push locale strings", () => {
  const keys = (o: object, prefix = ""): string[] =>
    Object.entries(o).flatMap(([k, v]) =>
      typeof v === "object" && v !== null
        ? keys(v, `${prefix}${k}.`)
        : [`${prefix}${k}`],
    );

  it("ja and en define the same push keys", async () => {
    const { push: ja } = await import("../i18n/locales/ja.json");
    const { push: en } = await import("../i18n/locales/en.json");
    expect(keys(ja).sort()).toEqual(keys(en).sort());
  });
});
