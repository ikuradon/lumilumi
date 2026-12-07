/**
 * nostr-login readiness for the push flows (no SDK import; the root layout feeds it).
 *
 * - `nostrLoginReady` resolves once the layout finished nostr-login `init` (or gave up).
 * - `liveSignerPubkey()` is the account of the last `nlAuth` login/signup event, i.e. a
 *   signer nostr-login actually authenticated. A remembered account whose signer is not
 *   available (no `nlAuth`) is not live, and using `window.nostr` then would open the
 *   login screen.
 */
let resolveReady: () => void = () => {};
export const nostrLoginReady: Promise<void> = new Promise((resolve) => {
  resolveReady = resolve;
});

export const markNostrLoginReady = (): void => resolveReady();

let livePubkey: string | undefined;
const listeners = new Set<() => void>();

export const liveSignerPubkey = (): string | undefined => livePubkey;

/** Calls `fn` whenever an `nlAuth` event arrives (the live signer may have changed). */
export const onLiveSignerChange = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/**
 * `nlAuth` listener (registered before nostr-login `init`). A read-only session
 * (`method: "readOnly"`) cannot sign and is not a live signer.
 */
export const trackNostrLoginAuth = (e: Event): void => {
  const detail = (e as CustomEvent).detail as
    { type?: unknown; pubkey?: unknown; method?: unknown } | undefined;
  if (detail?.type === "logout") {
    livePubkey = undefined;
  } else if (detail?.type === "login" || detail?.type === "signup") {
    livePubkey =
      typeof detail.pubkey === "string" && detail.method !== "readOnly"
        ? detail.pubkey
        : undefined;
  } else {
    return;
  }
  for (const fn of listeners) {
    fn();
  }
};

/** Waits for nostr-login (bounded), then tells whether `account`'s signer is live. */
export const signerLiveFor = async (
  account: string,
  timeoutMs = 10_000,
): Promise<boolean> => {
  await Promise.race([
    nostrLoginReady,
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
  return !!account && livePubkey === account;
};
