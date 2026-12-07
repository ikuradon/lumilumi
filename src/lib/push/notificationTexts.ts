/**
 * Texts of the notifications the Service Worker shows (ja/en from the app's locale files;
 * only the `push` subtree is bundled into the worker).
 */
import type { NotificationTexts } from "@nostr-push/sw";
import { push as en } from "../i18n/locales/en.json";
import { push as ja } from "../i18n/locales/ja.json";

export const notificationTexts = (language: string): NotificationTexts => {
  const s = /^ja\b/i.test(language) ? ja.sw : en.sw;
  return {
    appName: s.appName,
    genericTitle: s.genericTitle,
    genericBody: s.genericBody,
    categoryTitles: { ...s.categoryTitles },
    wakeTitle: s.wakeTitle,
    wakeBody: (count) =>
      count && count > 1
        ? s.wakeBodyCount.replace("{count}", String(count))
        : s.wakeBody,
    activationTitle: s.activationTitle,
    activationBody: s.activationBody,
    expiringTitle: s.expiringTitle,
    expiringBody: s.expiringBody,
    testTitle: s.testTitle,
    testBody: s.testBody,
  };
};
