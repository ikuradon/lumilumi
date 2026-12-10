/**
 * Users of the push pilot keep working: the pilot registered with the low-level client
 * (`NostrPushClient.create`, routing records in IndexedDB) and kept its own prefs in
 * localStorage. The manager shows them `on` from the records; the old prefs are imported
 * once (categories only, never DM consent).
 */
import {
  MemoryRecordStore,
  NostrPushClient,
  subscribeWithKey,
} from "@nostr-push/sdk";
import {
  createTestPush,
  fakeSigner,
  type TestPush,
  type TestPushOverrides,
} from "@nostr-push/sdk/testing";
import { verifyEvent } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import { importLegacyPrefs, LEGACY_PREFS_KEY } from "./legacyPrefs";

/** `localStorage` stand-in (the kit has none). */
class Storage {
  readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

/** A tab of lumilumi: no configured gateway, nostr-tools' verifier, lazily loaded. */
const tab = (over: TestPushOverrides = {}): TestPush =>
  createTestPush({
    configuredGateway: null,
    options: {
      verifier: verifyEvent,
      listen: { serviceWorkerMessages: false, coldTap: false },
    },
    ...over,
  });

/**
 * What the pilot's `enablePush` did: L1 create, then its own prefs. `sent`: the categories the
 * gateway got (default `categories`; a gateway refuses one it does not advertise).
 */
const pilotEnable = async (
  t: TestPush,
  storage: Storage,
  categories: string[],
  sent: string[] = categories,
) => {
  const { gateway: gw, signer } = t;
  const client = new NostrPushClient({
    gateway: gw.origin,
    store: t.store,
    signer,
    fetch: gw.fetch,
  });
  const meta = await client.metadata(true);
  const { subscription } = await subscribeWithKey(
    t.pushManager,
    meta.vapid_public_key,
  );
  const { settings } = await client.create({
    subscription,
    vapidPublicKey: meta.vapid_public_key,
    preferences: {
      categories: sent as never,
    },
  });
  storage.setItem(
    LEGACY_PREFS_KEY,
    JSON.stringify({
      enabled: true,
      gateway: gw.origin,
      account: signer.pubkey,
      sub: settings.id,
      endpoint: subscription.endpoint,
      vapidPublicKey: meta.vapid_public_key,
      categories,
      epoch: 2,
    }),
  );
  return settings;
};

const setup = () => {
  const t = tab();
  return { ...t, gw: t.gateway, pm: t.pushManager, storage: new Storage() };
};

const calls = (c: ReturnType<typeof setup>) =>
  c.gw.seen.map((s) => `${s.method} ${s.path}`);

describe("pilot users after the update", () => {
  it("a pilot registration shows on, with its categories; DM asks again", async () => {
    const c = setup();
    const settings = await pilotEnable(c, c.storage, [
      "reply",
      "mention",
      "dm",
    ]);
    const { push } = c;
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("on");
    expect(push.state.gateway?.origin).toBe(c.gw.origin);
    // DM is not taken over as consented: the push server still sends it, the choice is
    // off until the user agrees again (the page's DM notice).
    expect(push.state.desired).toEqual({
      categories: ["reply", "mention"],
      dm: false,
    });
    expect(push.state.applied?.dm).toBe(true);
    expect(push.state.attention).toBe("pending");
    // The old prefs are dropped, nothing imported over the records.
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).toBeNull();
    // Bearer calls use the pilot's record.
    expect((await push.sendTest()).ok).toBe(true);
    expect(calls(c)).toContain(`POST /v1/subscriptions/${settings.id}/test`);
    // Turning off removes the pilot's subscription at the gateway.
    expect((await push.disable()).ok).toBe(true);
    expect(push.state.status).toBe("off");
    expect(c.gw.subs.has(settings.id)).toBe(false);
    expect(c.pm.subscription).toBeNull();
    push.dispose();
  });

  it("an edit after the update PATCHes the pilot's subscription", async () => {
    const c = setup();
    const settings = await pilotEnable(c, c.storage, [
      "reply",
    ]);
    const { push } = c;
    await push.setAccount(c.signer.pubkey);
    await push.start();
    const out = await push.setCategories(["reply", "mention"]);
    expect(out.ok).toBe(true);
    expect(c.gw.subs.get(settings.id)?.settings.preferences.categories).toEqual([
      "reply",
      "mention",
    ]);
    push.dispose();
  });

  it("a pilot user who turned notifications off: off, the prefs dropped", async () => {
    const c = setup();
    // What the pilot's disable left.
    c.storage.setItem(
      LEGACY_PREFS_KEY,
      JSON.stringify({ enabled: false, gateway: c.gw.origin, epoch: 3 }),
    );
    const { push } = c;
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("off");
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).toBeNull();
    expect(calls(c)).toEqual([]);
    push.dispose();
  });

  it("an enabled pilot registration whose records are gone: its categories, never DM", async () => {
    const c = setup();
    // Stored prefs with a category the app does not know (the gateway got the others).
    await pilotEnable(
      c,
      c.storage,
      ["mention", "dm", "bogus"],
      ["mention", "dm"],
    );
    // The site data of IndexedDB was cleared, localStorage kept.
    const { push } = tab({
      gateway: c.gw,
      pushManager: c.pm,
      signer: c.signer,
      store: new MemoryRecordStore(),
    });
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("off");
    const before = c.gw.seen.length;
    expect(await importLegacyPrefs(push, c.storage)).toBe("imported");
    expect(push.state.desired).toEqual({ categories: ["mention"], dm: false });
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).toBeNull();
    expect(c.gw.seen.length).toBe(before); // nothing sent
    push.dispose();
  });

  it("a pending category choice of an on account is not applied (documented loss)", async () => {
    const c = setup();
    await pilotEnable(c, c.storage, ["reply"]);
    const prefs = JSON.parse(c.storage.getItem(LEGACY_PREFS_KEY) ?? "{}");
    c.storage.setItem(
      LEGACY_PREFS_KEY,
      JSON.stringify({
        ...prefs,
        categories: ["reply", "mention"],
        categoriesPending: true,
      }),
    );
    const { push } = c;
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("on");
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(push.state.desired?.categories).toEqual(["reply"]);
    push.dispose();
  });

  it("another account's pilot prefs wait for that account", async () => {
    const c = setup();
    const other = fakeSigner();
    c.storage.setItem(
      LEGACY_PREFS_KEY,
      JSON.stringify({ account: other.pubkey, categories: ["reply"] }),
    );
    const { push } = c;
    expect(await importLegacyPrefs(push, c.storage)).toBe("later"); // unknown account
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(await importLegacyPrefs(push, c.storage)).toBe("later");
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).not.toBeNull();
    await push.setAccount(other.pubkey);
    expect(await importLegacyPrefs(push, c.storage)).toBe("imported");
    push.dispose();
  });

  it("a choice made in the manager is not overwritten", async () => {
    const c = setup();
    c.storage.setItem(LEGACY_PREFS_KEY, JSON.stringify({ categories: ["reply"] }));
    const { push } = c;
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect((await push.setCategories(["zap"])).ok).toBe(true);
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(push.state.desired?.categories).toEqual(["zap"]);
    push.dispose();
  });

  it("a refused import keeps the key for the next load", async () => {
    const storage = new Storage();
    storage.setItem(LEGACY_PREFS_KEY, JSON.stringify({ categories: ["reply"] }));
    const state = { account: "ab".repeat(32), status: "off", desired: null };
    const push = {
      getSnapshot: () => state as never,
      setCategories: async () =>
        ({ ok: false, reason: "accountMismatch", action: "retry" }) as const,
    };
    expect(await importLegacyPrefs(push, storage)).toBe("later");
    expect(storage.getItem(LEGACY_PREFS_KEY)).not.toBeNull();
  });

  it("unreadable prefs are dropped", async () => {
    const c = setup();
    c.storage.setItem(LEGACY_PREFS_KEY, "{not json");
    const { push } = c;
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(await importLegacyPrefs(push, c.storage)).toBe("none");
    push.dispose();
  });
});
