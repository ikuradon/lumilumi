/** lumilumi's account as the push manager needs it. */

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/**
 * lumilumi's account for the manager: the hex pubkey; `null` when none is set up;
 * `undefined` while the saved settings are not loaded yet (unknown, not signed out).
 */
export const accountOf = (
  pubkey: string,
  savedSettings: string | null,
): string | null | undefined => {
  if (pubkey) {
    return HEX_PUBKEY.test(pubkey) ? pubkey : null;
  }
  try {
    const saved = JSON.parse(savedSettings ?? "null");
    return typeof saved?.pubkey === "string" && saved.pubkey !== ""
      ? undefined
      : null;
  } catch {
    return null;
  }
};
