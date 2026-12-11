/**
 * The private tags of the mute lists (kind 10000) lumilumi itself just decrypted, by
 * ciphertext, in memory for this page only (a few entries, copies). lumilumi decrypts every
 * mute list it stores (`toMuteList`, also right after its own mute edits), so the push private
 * mute feed (`./privateMutes`) finds the tags here and does not ask the signer again.
 *
 * Imported by `#lib/func/settings.ts` (main bundle): no SDK import here.
 */
const MAX = 8;
const known = new Map<string, string[][]>();

/** `tags` as the plaintext of `content` (ignored unless an array of string arrays). */
export const rememberPrivateTags = (content: string, tags: unknown): void => {
  if (
    !content ||
    !Array.isArray(tags) ||
    !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
  ) {
    return;
  }
  known.delete(content);
  // A copy: lumilumi's mute edits push to the array they got before publishing.
  known.set(content, (tags as string[][]).map((t) => [...t]));
  while (known.size > MAX) {
    known.delete(known.keys().next().value as string);
  }
};

/** The tags remembered for `content`, if any. */
export const knownPrivateTags = (content: string): string[][] | undefined =>
  known.get(content)?.map((t) => [...t]);

/** Tests only. */
export const forgetPrivateTags = (): void => known.clear();
