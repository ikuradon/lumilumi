/**
 * Texts of the notifications the Service Worker shows, straight from the app's locale files
 * (ja/en; only the `push` subtree is bundled into the worker).
 */
import type { NotificationTexts } from "@nostr-push/sw";
import { push as en } from "../i18n/locales/en.json";
import { push as ja } from "../i18n/locales/ja.json";

export const notificationTexts = (language: string): NotificationTexts => {
  const s = /^ja\b/i.test(language) ? ja.sw : en.sw;
  return { ...s, categoryTitles: { ...s.categoryTitles } };
};
