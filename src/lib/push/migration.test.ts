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
import { describe, expect, it } from "vitest";
import { importLegacyPrefs, LEGACY_PREFS_KEY } from "./legacyPrefs";
import {
  FakeGateway,
  FakePushManager,
  MemoryStorage,
  testPush,
  testSigner,
} from "./testing";

class Storage extends MemoryStorage {
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

/** What the pilot's `enablePush` did: L1 create, then its own prefs. */
const pilotEnable = async (
  gw: FakeGateway,
  pm: FakePushManager,
  store: MemoryRecordStore,
  signer: ReturnType<typeof testSigner>,
  storage: Storage,
  categories: string[],
) => {
  const client = new NostrPushClient({
    gateway: gw.origin,
    store,
    signer,
    fetch: gw.fetch,
  });
  const meta = await client.metadata(true);
  const { subscription } = await subscribeWithKey(pm, meta.vapid_public_key);
  const { settings } = await client.create({
    subscription,
    vapidPublicKey: meta.vapid_public_key,
    preferences: {
      categories: categories as never,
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

const setup = () => ({
  gw: new FakeGateway(),
  pm: new FakePushManager(),
  store: new MemoryRecordStore(),
  signer: testSigner(),
  storage: new Storage(),
});

describe("pilot users after the update", () => {
  it("a pilot registration shows on, with its categories; DM asks again", async () => {
    const c = setup();
    const settings = await pilotEnable(c.gw, c.pm, c.store, c.signer, c.storage, [
      "reply",
      "zap",
      "dm",
    ]);
    const push = testPush(c);
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("on");
    expect(push.state.gateway?.origin).toBe(c.gw.origin);
    // DM is not taken over as consented: the push server still sends it, the choice is
    // off until the user agrees again (the page's DM notice).
    expect(push.state.desired).toEqual({
      categories: ["reply", "zap"],
      dm: false,
    });
    expect(push.state.applied?.dm).toBe(true);
    expect(push.state.attention).toBe("pending");
    // The old prefs are dropped, nothing imported over the records.
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).toBeNull();
    // Bearer calls use the pilot's record.
    expect((await push.sendTest()).ok).toBe(true);
    expect(c.gw.calls).toContain(`POST /subscriptions/${settings.id}/test`);
    // Turning off removes the pilot's subscription at the gateway.
    expect((await push.disable()).ok).toBe(true);
    expect(push.state.status).toBe("off");
    expect(c.gw.subs.has(settings.id)).toBe(false);
    expect(c.pm.subscription).toBeNull();
    push.dispose();
  });

  it("an edit after the update PATCHes the pilot's subscription", async () => {
    const c = setup();
    const settings = await pilotEnable(c.gw, c.pm, c.store, c.signer, c.storage, [
      "reply",
    ]);
    const push = testPush(c);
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
    const push = testPush(c);
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("off");
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).toBeNull();
    expect(c.gw.calls).toEqual([]);
    push.dispose();
  });

  it("an enabled pilot registration whose records are gone: its categories, never DM", async () => {
    const c = setup();
    await pilotEnable(c.gw, c.pm, c.store, c.signer, c.storage, [
      "mention",
      "dm",
      "bogus",
    ]);
    // The site data of IndexedDB was cleared, localStorage kept.
    const push = testPush({ ...c, store: new MemoryRecordStore() });
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("off");
    const before = c.gw.calls.length;
    expect(await importLegacyPrefs(push, c.storage)).toBe("imported");
    expect(push.state.desired).toEqual({ categories: ["mention"], dm: false });
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).toBeNull();
    expect(c.gw.calls.length).toBe(before); // nothing sent
    push.dispose();
  });

  it("a pending category choice of an on account is not applied (documented loss)", async () => {
    const c = setup();
    await pilotEnable(c.gw, c.pm, c.store, c.signer, c.storage, ["reply"]);
    const prefs = JSON.parse(c.storage.getItem(LEGACY_PREFS_KEY) ?? "{}");
    c.storage.setItem(
      LEGACY_PREFS_KEY,
      JSON.stringify({
        ...prefs,
        categories: ["reply", "mention"],
        categoriesPending: true,
      }),
    );
    const push = testPush(c);
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(push.state.status).toBe("on");
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(push.state.desired?.categories).toEqual(["reply"]);
    push.dispose();
  });

  it("another account's pilot prefs wait for that account", async () => {
    const c = setup();
    const other = testSigner();
    c.storage.setItem(
      LEGACY_PREFS_KEY,
      JSON.stringify({ account: other.pubkey, categories: ["reply"] }),
    );
    const push = testPush(c);
    expect(await importLegacyPrefs(push, c.storage)).toBe("later"); // unknown account
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(await importLegacyPrefs(push, c.storage)).toBe("later");
    expect(c.storage.getItem(LEGACY_PREFS_KEY)).not.toBeNull();
    await push.setAccount(other.pubkey);
    expect(await importLegacyPrefs(push, c.storage)).toBe("imported");
    push.dispose();
  });

  it("unreadable prefs are dropped", async () => {
    const c = setup();
    c.storage.setItem(LEGACY_PREFS_KEY, "{not json");
    const push = testPush(c);
    await push.setAccount(c.signer.pubkey);
    await push.start();
    expect(await importLegacyPrefs(push, c.storage)).toBe("dropped");
    expect(await importLegacyPrefs(push, c.storage)).toBe("none");
    push.dispose();
  });
});
