import {
  MemoryRecordStore,
  NostrPushClient,
  NostrPushError,
  type RecordStore,
} from "@nostr-push/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { loadPushPrefs, type PushPrefs, savePushPrefs } from "./prefs";
import {
  disablePush,
  editCategories,
  enablePush,
  PushFlowError,
  type PushEnv,
  pushErrorText,
  readPushSettings,
  retireOthers,
  runStartupUpkeep,
  sendTestPush,
} from "./registration";
import {
  FakeGateway,
  FakePushManager,
  MemoryStorage,
  type TestSigner,
  testSigner,
} from "./testing";

const DAY = 86400;

interface Ctx {
  gw: FakeGateway;
  pm: FakePushManager;
  store: RecordStore;
  storage: MemoryStorage;
  signer: TestSigner;
  permission: string;
  now: number;
  env: PushEnv;
}

let c: Ctx;

const makeEnv = (ctx: Omit<Ctx, "env">): PushEnv => ({
  store: ctx.store,
  storage: ctx.storage,
  client: (gateway) =>
    new NostrPushClient({
      gateway,
      store: ctx.store,
      signer: ctx.signer,
      fetch: ctx.gw.fetch,
      now: () => c.now,
    }),
  pushManager: async () => ctx.pm,
  permission: () => c.permission,
  fetch: ctx.gw.fetch,
});

beforeEach(() => {
  const base = {
    gw: new FakeGateway(),
    pm: new FakePushManager(),
    store: new MemoryRecordStore(),
    storage: new MemoryStorage(),
    signer: testSigner(),
    permission: "granted",
    now: 1_800_000_000,
  };
  c = { ...base, env: makeEnv(base) };
});

const enable = (categories?: string[]) =>
  enablePush(c.env, {
    gateway: c.gw.origin,
    account: c.signer.pubkey,
    ...(categories ? { categories } : {}),
    requestPermission: async () => c.permission,
  });

const upkeep = (loggedOut = false) =>
  runStartupUpkeep(c.env, {
    currentPubkey: c.signer.pubkey,
    sessionPubkey: () => (loggedOut ? undefined : c.signer.pubkey),
    signerTimeoutMs: 50,
  });

const prefs = (): PushPrefs => loadPushPrefs(c.storage);
const current = async () =>
  (await c.store.listRecords()).filter((r) => !r.retired);
const gatewayCalls = () => c.gw.calls.filter((k) => !k.includes("well-known"));

describe("enablePush", () => {
  it("creates one subscription and stores the local prefs", async () => {
    const { prefs: p, settings } = await enable(["reply", "mention"]);
    expect(settings.preferences.categories).toEqual(["reply", "mention"]);
    expect(p).toMatchObject({
      enabled: true,
      gateway: c.gw.origin,
      account: c.signer.pubkey,
      sub: settings.id,
      endpoint: c.pm.subscription?.endpoint,
      vapidPublicKey: c.gw.vapid,
      categories: ["reply", "mention"],
    });
    expect(prefs()).toEqual(p);
    expect(await current()).toHaveLength(1);
    expect(await c.store.getValue("selected")).toMatchObject({ api: c.gw.api });
  });

  it("is refused without notification permission", async () => {
    c.permission = "denied";
    await expect(enable()).rejects.toMatchObject({ reason: "permission" });
    expect(c.gw.calls).toEqual([]);
    expect(prefs().enabled).toBe(false);
  });

  it("is refused when the signer is another account", async () => {
    await expect(
      enablePush(c.env, {
        gateway: c.gw.origin,
        account: testSigner().pubkey,
        requestPermission: async () => "granted",
      }),
    ).rejects.toBeInstanceOf(PushFlowError);
    expect(gatewayCalls()).toEqual([]);
    expect(prefs().enabled).toBe(false);
  });

  it("adopts the stored settings on a 200 re-create", async () => {
    // The gateway already has this endpoint for the account, edited elsewhere.
    await c.pm.subscribe({
      applicationServerKey: Uint8Array.from(
        atob(c.gw.vapid.replace(/-/g, "+").replace(/_/g, "/")),
        (ch) => ch.charCodeAt(0),
      ),
    });
    const seeded = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint, {
      categories: ["zap"],
    });
    seeded.settings.generation = 4;
    const { prefs: p, settings } = await enable(["reply", "mention"]);
    expect(settings.id).toBe(seeded.settings.id);
    expect(settings.preferences.categories).toEqual(["zap"]);
    expect(p.categories).toEqual(["zap"]);
    expect(c.gw.calls.some((k) => k.startsWith("PATCH"))).toBe(false);
  });
});

describe("one current record per (gateway, account)", () => {
  it("retires older records on create", async () => {
    await enable();
    const first = prefs().sub!;
    // Storage cleared: the app creates again with a new endpoint.
    await c.pm.subscription!.unsubscribe();
    savePushPrefs(c.storage, { ...prefs(), sub: undefined });
    c.gw.override("DELETE", { status: 503 });
    const r = await upkeep();
    expect(r.outcome).toBe("created");
    const recs = await c.store.listRecords();
    expect(recs.filter((x) => !x.retired).map((x) => x.sub)).toEqual([
      prefs().sub,
    ]);
    expect(recs.find((x) => x.sub === first)?.retired).toBe(true);
    expect(r.pendingDeletes).toBe(1);
  });

  it("retireOthers keeps other accounts and gateways", async () => {
    const base = { token: "t", retired: false, createdAt: 1 };
    await c.store.putRecord({ ...base, gateway: "g1", sub: "a", to: "p1" });
    await c.store.putRecord({ ...base, gateway: "g1", sub: "b", to: "p1" });
    await c.store.putRecord({ ...base, gateway: "g1", sub: "c", to: "p2" });
    await c.store.putRecord({ ...base, gateway: "g2", sub: "d", to: "p1" });
    expect(await retireOthers(c.store, "g1", "p1", "a")).toBe(1);
    const retired = (await c.store.listRecords()).filter((r) => r.retired);
    expect(retired.map((r) => r.sub)).toEqual(["b"]);
  });
});

describe("start-up upkeep", () => {
  it("does nothing before a gateway was ever set", async () => {
    expect(await upkeep()).toEqual({ outcome: "no-gateway" });
    expect(c.gw.calls).toEqual([]);
  });

  it("disabled: only retries retired deletes", async () => {
    await enable();
    const sub = prefs().sub!;
    c.gw.override("DELETE", "offline");
    const off = await disablePush(c.env);
    expect(off.pendingDeletes).toBe(1);
    expect((await c.store.listRecords())[0]).toMatchObject({
      sub,
      retired: true,
    });
    c.gw.calls.length = 0;

    const r = await upkeep();
    expect(r).toEqual({ outcome: "disabled", pendingDeletes: 0 });
    expect(c.gw.calls).toEqual([`DELETE /subscriptions/${sub}`]);
    expect(await c.store.listRecords()).toEqual([]);
  });

  it("permission revoked: no prompt, no subscribe, no gateway call", async () => {
    await enable();
    c.gw.calls.length = 0;
    c.permission = "default";
    const endpoint = c.pm.subscription!.endpoint;
    expect((await upkeep()).outcome).toBe("permission");
    expect(c.gw.calls).toEqual([]);
    expect(c.pm.subscription?.endpoint).toBe(endpoint);
  });

  it("skips another logged-in account and a logged-out signer", async () => {
    await enable();
    c.gw.calls.length = 0;
    const other = await runStartupUpkeep(c.env, {
      currentPubkey: testSigner().pubkey,
      sessionPubkey: () => c.signer.pubkey,
    });
    expect(other.outcome).toBe("account-mismatch");
    expect((await upkeep(true)).outcome).toBe("no-signer");
    expect(c.gw.calls).toEqual([]);
  });

  it("skips when the signer does not answer in time", async () => {
    await enable();
    c.signer.getPublicKey = () => new Promise(() => {});
    expect((await upkeep()).outcome).toBe("no-signer");
  });

  it("enabled but no local record: creates with the local categories", async () => {
    await enable(["reply"]);
    for (const r of await c.store.listRecords()) {
      await c.store.deleteRecord(r.gateway, r.sub, r.to);
    }
    const r = await upkeep();
    expect(r.outcome).toBe("created");
    expect(await current()).toHaveLength(1);
    // Same endpoint: the gateway answers 200 with the stored subscription.
    expect(prefs().categories).toEqual(["reply"]);
  });

  it("up to date: reconciles without renewing", async () => {
    await enable();
    c.gw.calls.length = 0;
    expect((await upkeep()).outcome).toBe("reconciled");
    expect(gatewayCalls()).toEqual([]);
  });

  it("renews a record older than a day", async () => {
    await enable();
    c.now += 2 * DAY;
    c.gw.calls.length = 0;
    expect((await upkeep()).outcome).toBe("reconciled");
    expect(gatewayCalls()).toEqual([
      `POST /subscriptions/${prefs().sub}/renew`,
    ]);
  });

  for (const [name, status, code] of [
    ["404", 404, "not_found"],
    ["401 invalid_token", 401, "invalid_token"],
  ] as const) {
    it(`renew ${name}: re-creates in the foreground`, async () => {
      await enable();
      const old = prefs().sub!;
      c.gw.subs.delete(old);
      c.now += 2 * DAY;
      // reconcile's renew and the follow-up renew both fail
      c.gw.override(
        `POST /subscriptions/${old}/renew`,
        { status, body: { error: code } },
        false,
      );
      const r = await upkeep();
      expect(r.outcome).toBe("created");
      expect(prefs().sub).not.toBe(old);
      expect((await current()).map((x) => x.sub)).toEqual([prefs().sub]);
      // the old record was retired and its delete answered 404 → gone locally
      expect((await c.store.listRecords()).some((x) => x.sub === old)).toBe(
        false,
      );
    });
  }

  it("renew 409 gone: new push endpoint, then PUT /endpoint", async () => {
    await enable();
    const sub = prefs().sub!;
    const oldEndpoint = prefs().endpoint;
    c.gw.subs.get(sub)!.settings.status = "gone";
    c.now += 2 * DAY;
    const r = await upkeep();
    expect(r.outcome).toBe("replaced");
    expect(prefs().sub).toBe(sub);
    expect(prefs().endpoint).not.toBe(oldEndpoint);
    expect(prefs().endpoint).toBe(c.pm.subscription!.endpoint);
    expect(c.gw.subs.get(sub)!.endpoint).toBe(prefs().endpoint);
  });

  for (const [name, handler] of [
    ["offline", "offline"],
    ["503", { status: 503 }],
  ] as const) {
    it(`renew ${name}: left for the next start`, async () => {
      await enable();
      const sub = prefs().sub!;
      c.now += 2 * DAY;
      c.gw.override(`POST /subscriptions/${sub}/renew`, handler, false);
      const r = await upkeep();
      expect(r.outcome).toBe("deferred");
      expect(prefs().sub).toBe(sub);
      expect(await current()).toHaveLength(1);
      expect(c.gw.calls.some((k) => k.startsWith("POST /subscriptions "))).toBe(
        false,
      );
    });
  }

  it("browser endpoint changed: replaces the endpoint", async () => {
    await enable();
    const sub = prefs().sub!;
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const r = await upkeep();
    expect(r.outcome).toBe("replaced");
    expect(c.gw.calls).toContain(`PUT /subscriptions/${sub}/endpoint`);
    expect(prefs()).toMatchObject({
      sub,
      endpoint: c.pm.subscription!.endpoint,
    });
  });

  it("gateway VAPID key changed: resubscribes and replaces", async () => {
    await enable();
    const sub = prefs().sub!;
    const oldEndpoint = prefs().endpoint;
    const { fakeVapidKey } = await import("./testing");
    c.gw.vapid = fakeVapidKey();
    const r = await upkeep();
    expect(r.outcome).toBe("replaced");
    expect(prefs()).toMatchObject({ sub, vapidPublicKey: c.gw.vapid });
    expect(prefs().endpoint).not.toBe(oldEndpoint);
    expect(
      c.gw.bodies[c.gw.calls.indexOf(`PUT /subscriptions/${sub}/endpoint`)],
    ).toMatchObject({ vapid_public_key: c.gw.vapid });
  });

  it("replace 404: creates and retires the old record", async () => {
    await enable();
    const old = prefs().sub!;
    c.gw.subs.delete(old);
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const r = await upkeep();
    expect(r.outcome).toBe("created");
    expect(prefs().sub).not.toBe(old);
    expect((await current()).map((x) => x.sub)).toEqual([prefs().sub]);
  });

  it("replace 409 endpoint_exists: deletes the other id and retries once", async () => {
    await enable();
    const sub = prefs().sub!;
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint);
    const r = await upkeep();
    expect(r.outcome).toBe("replaced");
    expect(c.gw.calls).toContain(`DELETE /subscriptions/${other.settings.id}`);
    expect(c.gw.subs.has(other.settings.id)).toBe(false);
    expect(c.gw.subs.get(sub)!.endpoint).toBe(c.pm.subscription!.endpoint);
  });

  it("errors never escape", async () => {
    await enable();
    c.gw.override("GET /.well-known", { status: 500 });
    const r = await upkeep();
    expect(r.outcome).toBe("error");
  });
});

describe("settings edits", () => {
  it("category edit keeps the other preference members", async () => {
    await enable();
    const sub = c.gw.subs.get(prefs().sub!)!;
    sub.settings.preferences = {
      ...sub.settings.preferences,
      from: { reaction: "follows" },
      mutes: { words: ["spoiler"] },
      public_mute_list: false,
    };
    const s = await editCategories(c.env, c.signer.pubkey, ["reply", "dm"]);
    expect(s.preferences).toEqual({
      categories: ["reply", "dm"],
      from: { reaction: "follows" },
      mutes: { words: ["spoiler"] },
      public_mute_list: false,
    });
    expect(prefs().categories).toEqual(["reply", "dm"]);
    expect(s.generation).toBe(2);
  });

  it("read adopts the server state; test uses the bearer token", async () => {
    await enable();
    c.gw.subs.get(prefs().sub!)!.settings.preferences.categories = ["zap"];
    const s = await readPushSettings(c.env, c.signer.pubkey);
    expect(s.preferences.categories).toEqual(["zap"]);
    expect(prefs().categories).toEqual(["zap"]);
    await sendTestPush(c.env, c.signer.pubkey);
    expect(c.gw.calls).toContain(`POST /subscriptions/${prefs().sub}/test`);
  });

  it("edits are refused for another account", async () => {
    await enable();
    await expect(
      editCategories(c.env, testSigner().pubkey, ["reply"]),
    ).rejects.toMatchObject({ reason: "account" });
  });
});

describe("disablePush", () => {
  it("deletes, unsubscribes and clears the local prefs", async () => {
    await enable();
    const sub = prefs().sub!;
    const r = await disablePush(c.env);
    expect(r.pendingDeletes).toBe(0);
    expect(c.gw.subs.has(sub)).toBe(false);
    expect(await c.store.listRecords()).toEqual([]);
    expect(c.pm.subscription).toBeNull();
    expect(prefs()).toEqual({ enabled: false, gateway: c.gw.origin });
  });

  it("keeps the browser subscription while another account uses it", async () => {
    await enable();
    await c.store.putRecord({
      gateway: c.gw.api,
      sub: "other",
      to: "b".repeat(64),
      token: "t",
      retired: false,
      createdAt: 1,
    });
    await disablePush(c.env);
    expect(c.pm.subscription).not.toBeNull();
  });

  it("removes a registration of another account without its signer", async () => {
    await enable();
    const sub = prefs().sub!;
    // Logged in as someone else now: the bearer delete needs no signer.
    c.signer.signEvent = async () => {
      throw new Error("must not sign");
    };
    await disablePush(c.env);
    expect(c.gw.subs.has(sub)).toBe(false);
  });
});

describe("pushErrorText", () => {
  it("maps errors to i18n keys", () => {
    expect(pushErrorText(new PushFlowError("permission")).key).toBe(
      "push.error.permission",
    );
    expect(pushErrorText(new NostrPushError(403, { error: "closed" }))).toEqual(
      { key: "push.error.gateway", params: { status: "403", code: "closed" } },
    );
    expect(pushErrorText(new Error("x"))).toEqual({
      key: "push.error.generic",
      params: { message: "x" },
    });
  });
});
