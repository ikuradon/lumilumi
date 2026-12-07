import {
  MemoryRecordStore,
  type Nip07Signer,
  NostrPushClient,
  NostrPushError,
  type RecordStore,
  type Settings,
  SignerMismatchError,
} from "@nostr-push/sdk";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { beforeEach, describe, expect, it } from "vitest";
import { loadPushPrefs, type PushPrefs, savePushPrefs } from "./prefs";
import {
  boundSigner,
  disablePush,
  localLock,
  editCategories,
  enablePush,
  isPreparedFor,
  prepareGateway,
  PushFlowError,
  type PushEnv,
  pushErrorText,
  readPushSettings,
  repairPush,
  retireOthers,
  runStartupUpkeep,
  safeError,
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
  /** Calls of the app's (live) signer: start-up upkeep must make none. */
  signerCalls: number;
  pushManagerCalls: number;
  env: PushEnv;
}

let c: Ctx;

const liveSigner: Nip07Signer = {
  getPublicKey: () => {
    c.signerCalls++;
    return c.signer.getPublicKey();
  },
  signEvent: (t) => {
    c.signerCalls++;
    return c.signer.signEvent(t);
  },
};

const makeEnv = (ctx: Omit<Ctx, "env">): PushEnv => ({
  store: ctx.store,
  storage: ctx.storage,
  client: (gateway, signer) =>
    new NostrPushClient({
      gateway,
      store: ctx.store,
      signer: signer ?? liveSigner,
      fetch: ctx.gw.fetch,
      now: () => c.now,
    }),
  pushManager: async () => {
    c.pushManagerCalls++;
    return ctx.pm;
  },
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
    signerCalls: 0,
    pushManagerCalls: 0,
  };
  c = { ...base, env: makeEnv(base) };
});

const prepare = () => prepareGateway(c.env, c.gw.origin, c.signer.pubkey);

const enable = async (categories?: string[]) =>
  enablePush(c.env, {
    prepared: await prepare(),
    gatewayInput: c.gw.origin,
    account: c.signer.pubkey,
    ...(categories ? { categories } : {}),
    requestPermission: async () => c.permission,
  });

/** Start-up upkeep: counts the live signer calls it makes (must be none). */
const upkeep = async () => {
  const before = c.signerCalls;
  const r = await runStartupUpkeep(c.env, { currentPubkey: c.signer.pubkey });
  expect(c.signerCalls).toBe(before);
  return r;
};

const repair = () => repairPush(c.env, c.signer.pubkey);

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
    expect(gatewayCalls()).toEqual([]);
    expect(prefs().enabled).toBe(false);
  });

  it("Load refuses a signer of another account before touching PushManager", async () => {
    await expect(
      prepareGateway(c.env, c.gw.origin, testSigner().pubkey),
    ).rejects.toMatchObject({ reason: "account" });
    expect(c.pushManagerCalls).toBe(0);
    expect(c.pm.calls).toBe(0);
    expect(gatewayCalls()).toEqual([]);
    expect(prefs().enabled).toBe(false);
  });

  it("Enable reuses the loaded metadata (no fetch before subscribe)", async () => {
    const prepared = await prepare();
    c.gw.calls.length = 0;
    let permissionAsked = 0;
    await enablePush(c.env, {
      prepared,
      gatewayInput: `${c.gw.origin}/some/path`,
      account: c.signer.pubkey,
      requestPermission: async () => {
        permissionAsked++;
        return "granted";
      },
    });
    expect(permissionAsked).toBe(1);
    expect(c.gw.calls).toEqual(["POST /subscriptions"]);
  });

  it("URL edited after DM consent: Enable is refused, nothing changes", async () => {
    const prepared = await prepare();
    c.pm.calls = 0;
    let permissionAsked = 0;
    const attempt = (gatewayInput: string, account = c.signer.pubkey) =>
      enablePush(c.env, {
        prepared,
        gatewayInput,
        account,
        categories: ["reply", "dm"],
        requestPermission: async () => {
          permissionAsked++;
          return "granted";
        },
      });
    expect(
      isPreparedFor(
        c.env,
        prepared,
        "https://gw-b.example.org",
        c.signer.pubkey,
      ),
    ).toBe(false);
    await expect(attempt("https://gw-b.example.org")).rejects.toMatchObject({
      reason: "stale",
    });
    // another logged-in account than at Load
    await expect(
      attempt(c.gw.origin, testSigner().pubkey),
    ).rejects.toMatchObject({ reason: "stale" });
    expect(permissionAsked).toBe(0);
    expect(c.pm.calls).toBe(0);
    expect(gatewayCalls()).toEqual([]);
    expect(prefs().enabled).toBe(false);
  });

  it("failed reload: no prepared gateway, Enable is refused", async () => {
    c.gw.override("GET /.well-known", { status: 500 });
    await expect(prepare()).rejects.toBeInstanceOf(NostrPushError);
    await expect(
      enablePush(c.env, {
        prepared: undefined,
        gatewayInput: c.gw.origin,
        account: c.signer.pubkey,
        requestPermission: async () => "granted",
      }),
    ).rejects.toMatchObject({ reason: "stale" });
    expect(c.pm.calls).toBe(0);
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

describe("create follow-ups that fail after the gateway accepted (incomplete)", () => {
  /**
   * The gateway stores Enable's create but its answer is lost: the retried POST is answered
   * `200` with that subscription, whose settings differ (generation 1, same `create_id`).
   */
  const lostCreate = (categories: Settings["preferences"]["categories"]) => {
    const held = c.gw.hold("POST /subscriptions");
    void held.reached.then(() => {
      const body = c.gw.bodies[c.gw.bodies.length - 1] as {
        endpoint: string;
        create_id: string;
      };
      const s = c.gw.seed(c.signer.pubkey, body.endpoint, { categories });
      s.settings = { ...s.settings, create_id: body.create_id };
      held.release();
    });
  };

  it("Enable is saved with the categories pending; Repair applies them", async () => {
    lostCreate(["dm", "mention"]);
    c.gw.override("PATCH", { status: 503 });
    const { prefs: p, settings } = await enable(["reply"]);
    expect(settings.preferences.categories).toEqual(["dm", "mention"]);
    expect(p).toMatchObject({
      enabled: true,
      sub: settings.id,
      categories: ["reply"],
      categoriesPending: true,
    });
    expect(prefs()).toEqual(p);
    expect((await current()).map((x) => x.sub)).toEqual([settings.id]);
    expect(await repair()).toBe("reconciled");
    expect(prefs().categoriesPending).toBeUndefined();
    expect(prefs().categories).toEqual(["reply"]);
    expect(c.gw.subs.get(settings.id)!.settings.preferences.categories).toEqual(
      ["reply"],
    );
  });

  it("pending categories survive a re-create that answers with the same subscription", async () => {
    lostCreate(["dm", "mention"]);
    c.gw.override("PATCH", { status: 503 });
    const { prefs: p } = await enable(["reply"]);
    // The token is refused at renew: Repair re-creates, the gateway answers with the same id.
    c.gw.subs.get(p.sub!)!.token = "revoked";
    c.now += 2 * DAY;
    expect((await upkeep()).outcome).toBe("needs-attention");
    expect(await repair()).toBe("created");
    expect(prefs()).toMatchObject({ sub: p.sub, categories: ["reply"] });
    expect(prefs().categoriesPending).toBeUndefined();
    expect(c.gw.subs.get(p.sub!)!.settings.preferences.categories).toEqual([
      "reply",
    ]);
  });

  it("a category edit replaces the pending categories", async () => {
    lostCreate(["dm", "mention"]);
    c.gw.override("PATCH", { status: 503 });
    await enable(["reply"]);
    await editCategories(c.env, c.signer.pubkey, ["zap"]);
    expect(prefs().categoriesPending).toBeUndefined();
    expect(prefs().categories).toEqual(["zap"]);
  });

  it("without a failure the SDK's PATCH applies the categories (nothing pending)", async () => {
    lostCreate(["dm", "mention"]);
    const { prefs: p, settings } = await enable(["reply"]);
    expect(settings.preferences.categories).toEqual(["reply"]);
    expect(p.categoriesPending).toBeUndefined();
    expect(p.categories).toEqual(["reply"]);
  });
});

describe("one current record per (gateway, account)", () => {
  it("retires older records on create", async () => {
    await enable();
    const first = prefs().sub!;
    // Storage cleared: the app creates again with a new endpoint.
    await c.pm.subscription!.unsubscribe();
    savePushPrefs(c.storage, { ...prefs(), sub: undefined });
    expect((await upkeep()).outcome).toBe("needs-attention");
    // The create's own delete of the old record and the next start's retry both fail.
    c.gw.override("DELETE", { status: 503 });
    c.gw.override("DELETE", { status: 503 });
    expect(await repair()).toBe("created");
    expect(
      (await c.store.listRecords()).find((x) => x.sub === first)?.retired,
    ).toBe(true);
    const r = await upkeep();
    expect(r.pendingDeletes).toBe(1);
    expect(
      (await c.store.listRecords()).find((x) => x.sub === first)?.retired,
    ).toBe(true);
    await upkeep();
    const recs = await c.store.listRecords();
    expect(recs.filter((x) => !x.retired).map((x) => x.sub)).toEqual([
      prefs().sub,
    ]);
    expect(recs.find((x) => x.sub === first)).toBeUndefined();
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
    const off = await disablePush(c.env, c.signer.pubkey);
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

  it("skips another logged-in account", async () => {
    await enable();
    c.gw.calls.length = 0;
    const other = await runStartupUpkeep(c.env, {
      currentPubkey: testSigner().pubkey,
    });
    expect(other.outcome).toBe("account-mismatch");
    expect(c.gw.calls).toEqual([]);
  });

  it("remembered account without a live signer: bearer upkeep, no signer call", async () => {
    await enable();
    // nostr-login restored no signer: any use of it would open the login screen.
    c.signer.getPublicKey = () => {
      throw new Error("login UI");
    };
    c.signer.signEvent = () => {
      throw new Error("login UI");
    };
    c.signerCalls = 0;
    expect((await upkeep()).outcome).toBe("reconciled");
    c.now += 2 * DAY;
    c.gw.calls.length = 0;
    expect((await upkeep()).outcome).toBe("reconciled");
    expect(gatewayCalls()).toEqual([
      `POST /subscriptions/${prefs().sub}/renew`,
    ]);
    expect(c.signerCalls).toBe(0);
  });

  it("enabled but no local record: needs attention, then repair creates", async () => {
    await enable(["reply"]);
    for (const r of await c.store.listRecords()) {
      await c.store.deleteRecord(r.gateway, r.sub, r.to);
    }
    c.gw.calls.length = 0;
    expect((await upkeep()).outcome).toBe("needs-attention");
    expect(prefs().attention).toBe("repair");
    expect(gatewayCalls()).toEqual([]);
    expect(await repair()).toBe("created");
    expect(prefs().attention).toBeUndefined();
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
    it(`renew ${name}: needs attention, re-created by the foreground repair`, async () => {
      await enable();
      const old = prefs().sub!;
      c.gw.subs.delete(old);
      c.now += 2 * DAY;
      c.gw.override(
        `POST /subscriptions/${old}/renew`,
        { status, body: { error: code } },
        false,
      );
      c.gw.calls.length = 0;
      expect((await upkeep()).outcome).toBe("needs-attention");
      expect(c.gw.calls.includes("POST /subscriptions")).toBe(false);
      // reconcile's failure carries the status: no second renew
      expect(
        c.gw.calls.filter((k) => k === `POST /subscriptions/${old}/renew`),
      ).toHaveLength(1);
      expect(await repair()).toBe("created");
      await upkeep();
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

  it("replace 404: needs attention; repair creates and retires the old record", async () => {
    await enable();
    const old = prefs().sub!;
    c.gw.subs.delete(old);
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    expect((await upkeep()).outcome).toBe("needs-attention");
    expect(await repair()).toBe("created");
    expect(prefs().sub).not.toBe(old);
    expect((await current()).map((x) => x.sub)).toEqual([prefs().sub]);
  });

  it("replace 409 endpoint_exists (other id unknown here): attention, then repair adopts it", async () => {
    await enable();
    const sub = prefs().sub!;
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint);
    expect((await upkeep()).outcome).toBe("needs-attention");
    expect(c.gw.subs.has(other.settings.id)).toBe(true);
    // The create for the endpoint answers with the other id; the stale record is deleted.
    expect(await repair()).toBe("created");
    expect(prefs().sub).toBe(other.settings.id);
    expect(c.gw.subs.has(sub)).toBe(false);
    expect((await current()).map((x) => x.sub)).toEqual([other.settings.id]);
  });

  it("replace 409 endpoint_exists: repair keeps the user's categories on the adopted subscription", async () => {
    await enable(["reply"]);
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint, {
      categories: ["dm", "mention"],
    });
    expect((await upkeep()).outcome).toBe("needs-attention");
    expect(await repair()).toBe("created");
    expect(prefs().sub).toBe(other.settings.id);
    expect(prefs().categories).toEqual(["reply"]);
    expect(
      c.gw.subs.get(other.settings.id)!.settings.preferences.categories,
    ).toEqual(["reply"]);
  });

  it("replace 409 endpoint_exists: a failed category PATCH saves the adopted subscription with the categories pending", async () => {
    await enable(["reply"]);
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint, {
      categories: ["dm", "mention"],
    });
    expect((await upkeep()).outcome).toBe("needs-attention");
    // The SDK flagged our record: Repair goes through reconcile's re-create. Its carry
    // PATCH, the app's category PATCH and Repair's own retry all fail.
    expect((await current())[0].endpointNeedsUpdate).toBe(true);
    c.gw.override("PATCH", { status: 503 });
    c.gw.override("PATCH", { status: 503 });
    c.gw.override("PATCH", { status: 503 });
    await expect(repair()).rejects.toMatchObject({ status: 503 });
    expect(prefs()).toMatchObject({
      sub: other.settings.id,
      categories: ["reply"],
      categoriesPending: true,
    });
    expect(prefs().attention).toBeUndefined();
    // A settings read shows the gateway's state but keeps the user's choice.
    expect(
      (await readPushSettings(c.env, c.signer.pubkey)).preferences.categories,
    ).toEqual(["dm", "mention"]);
    expect(prefs()).toMatchObject({
      categories: ["reply"],
      categoriesPending: true,
    });
    // Start-up upkeep never signs: the mark stays.
    expect((await upkeep()).outcome).toBe("reconciled");
    expect(prefs().categoriesPending).toBe(true);
    expect(await repair()).toBe("reconciled");
    expect(prefs().categoriesPending).toBeUndefined();
    expect(prefs()).toMatchObject({
      sub: other.settings.id,
      categories: ["reply"],
    });
    expect(
      c.gw.subs.get(other.settings.id)!.settings.preferences.categories,
    ).toEqual(["reply"]);
  });

  /**
   * The Service Worker flags the record (`endpointNeedsUpdate`) between the upkeep's record
   * read and `reconcile`, and another subscription already holds the endpoint.
   */
  const flagBeforeReconcile = (sub: string) => {
    // The gateway knows our subscription under an older endpoint (endpoints are unique).
    c.gw.subs.get(sub)!.endpoint = "https://push.example.com/old";
    const orig = c.env.client;
    c.env.client = (gateway, signer) => {
      const client = orig(gateway, signer);
      const reconcile = client.reconcile.bind(client);
      client.reconcile = async (opts) => {
        for (const r of await c.store.listRecords()) {
          if (!r.retired) {
            await c.store.putRecord({ ...r, endpointNeedsUpdate: true });
          }
        }
        return reconcile(opts);
      };
      return client;
    };
  };

  it("reconcile repair needs the signer at start-up: attention, no signer call", async () => {
    await enable();
    const sub = prefs().sub!;
    flagBeforeReconcile(sub);
    c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint);
    expect((await upkeep()).outcome).toBe("needs-attention");
    expect(prefs().sub).toBe(sub);
    expect(prefs().attention).toBe("repair");
  });

  it("reconcile drops our subscription for the endpoint's holder: repair adopts it", async () => {
    await enable();
    const sub = prefs().sub!;
    flagBeforeReconcile(sub);
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint);
    expect(await repair()).toBe("created");
    expect(prefs().sub).toBe(other.settings.id);
    expect(c.gw.subs.has(sub)).toBe(false);
    expect((await current()).map((x) => x.sub)).toEqual([other.settings.id]);
  });

  /** The browser moved to a new endpoint and the Service Worker could not replace it. */
  const swCouldNotReplace = async () => {
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    for (const r of await current()) {
      await c.store.putRecord({ ...r, endpointNeedsUpdate: true });
    }
  };

  it("flagged endpoint: reconcile moves it at start-up (bearer, no signer)", async () => {
    await enable(["reply"]);
    const sub = prefs().sub!;
    await swCouldNotReplace();
    expect((await upkeep()).outcome).toBe("replaced");
    expect(prefs()).toMatchObject({
      sub,
      endpoint: c.pm.subscription!.endpoint,
    });
    expect(c.gw.subs.get(sub)!.endpoint).toBe(c.pm.subscription!.endpoint);
    expect((await current())[0].endpointNeedsUpdate).toBeFalsy();
    expect((await upkeep()).outcome).toBe("reconciled");
  });

  for (const [name, generation] of [
    ["applied", 1],
    ["kept", 3],
  ] as const) {
    it(`flagged endpoint held by an unknown subscription (${name}): attention, then Repair adopts the re-create with the user's categories`, async () => {
      await enable(["reply"]);
      const sub = prefs().sub!;
      await swCouldNotReplace();
      const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint, {
        categories: ["dm", "mention"],
      });
      other.settings.generation = generation;
      expect((await upkeep()).outcome).toBe("needs-attention");
      expect(prefs()).toMatchObject({ sub, attention: "repair" });
      const posts = () =>
        c.gw.calls.filter((k) => k === "POST /subscriptions").length;
      const before = posts();
      expect(await repair()).toBe("created");
      expect(posts() - before).toBe(1); // reconcile's re-create only
      expect(prefs()).toMatchObject({
        sub: other.settings.id,
        endpoint: c.pm.subscription!.endpoint,
        categories: ["reply"],
      });
      expect(prefs().attention).toBeUndefined();
      expect(prefs().categoriesPending).toBeUndefined();
      expect(
        c.gw.subs.get(other.settings.id)!.settings.preferences.categories,
      ).toEqual(["reply"]);
      expect(c.gw.subs.has(sub)).toBe(false);
      expect((await current()).map((x) => x.sub)).toEqual([other.settings.id]);
      expect((await upkeep()).outcome).toBe("reconciled");
    });
  }

  it("flagged endpoint, record without preferences (written before 92540c2): Repair applies the user's categories", async () => {
    await enable(["reply"]);
    await swCouldNotReplace();
    for (const r of await current()) {
      const { preferences: _old, ...rest } = r;
      await c.store.putRecord(rest);
    }
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint, {
      categories: ["dm", "mention"],
    });
    expect(await repair()).toBe("created");
    expect(prefs()).toMatchObject({
      sub: other.settings.id,
      categories: ["reply"],
    });
    expect(
      c.gw.subs.get(other.settings.id)!.settings.preferences.categories,
    ).toEqual(["reply"]);
  });

  for (const status of [403, 429, 503]) {
    it(`flagged endpoint: a re-create answered ${status} fails Repair and keeps the mark`, async () => {
      await enable(["reply"]);
      const sub = prefs().sub!;
      await swCouldNotReplace();
      c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint);
      expect((await upkeep()).outcome).toBe("needs-attention");
      c.gw.override("POST /subscriptions", { status });
      await expect(repair()).rejects.toMatchObject({ status });
      expect(prefs()).toMatchObject({ sub, attention: "repair" });
    });
  }

  it("flagged endpoint: a refused signature fails Repair and keeps the mark", async () => {
    await enable(["reply"]);
    await swCouldNotReplace();
    c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint);
    expect((await upkeep()).outcome).toBe("needs-attention");
    const sign = c.signer.signEvent;
    c.signer.signEvent = async () => {
      throw new Error("user rejected");
    };
    await expect(repair()).rejects.toThrow();
    c.signer.signEvent = sign;
    expect(prefs().attention).toBe("repair");
  });

  it("flagged endpoint re-created but the category PATCH fails: adopted with the categories pending", async () => {
    await enable(["reply"]);
    await swCouldNotReplace();
    const other = c.gw.seed(c.signer.pubkey, c.pm.subscription!.endpoint, {
      categories: ["dm", "mention"],
    });
    other.settings.generation = 3; // the SDK keeps its settings; the app's PATCH fails
    c.gw.override("PATCH", { status: 503 });
    c.gw.override("PATCH", { status: 503 });
    await expect(repair()).rejects.toMatchObject({ status: 503 });
    expect(prefs()).toMatchObject({
      sub: other.settings.id,
      categories: ["reply"],
      categoriesPending: true,
    });
    expect(await repair()).toBe("reconciled");
    expect(
      c.gw.subs.get(other.settings.id)!.settings.preferences.categories,
    ).toEqual(["reply"]);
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
    const epoch = prefs().epoch ?? 0;
    const r = await disablePush(c.env, c.signer.pubkey);
    expect(r.pendingDeletes).toBe(0);
    expect(c.gw.subs.has(sub)).toBe(false);
    expect(await c.store.listRecords()).toEqual([]);
    expect(c.pm.subscription).toBeNull();
    expect(prefs()).toEqual({
      enabled: false,
      gateway: c.gw.origin,
      epoch: epoch + 1,
    });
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
    await disablePush(c.env, c.signer.pubkey);
    expect(c.pm.subscription).not.toBeNull();
  });

  it("removes a registration of another account without its signer", async () => {
    await enable();
    const sub = prefs().sub!;
    // Logged in as someone else now: the bearer delete needs no signer.
    c.signer.signEvent = async () => {
      throw new Error("must not sign");
    };
    await disablePush(c.env, testSigner().pubkey);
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
    expect(
      pushErrorText(new SignerMismatchError("a".repeat(64), "b".repeat(64))),
    ).toEqual({ key: "push.error.account" });
    expect(pushErrorText(new Error("secret body"))).toEqual({
      key: "push.error.generic",
      params: { message: "Error" },
    });
  });

  it("logs and texts never carry bodies or messages", () => {
    const e = new NostrPushError(400, {
      error: "<script>",
      detail: "echoed request",
    } as never);
    expect(safeError(e)).toBe("gateway 400");
    // well-formed but not a NIP-WP code: dropped too
    const odd = new NostrPushError(400, { error: "call_support_now" } as never);
    expect(safeError(odd)).toBe("gateway 400");
    expect(pushErrorText(odd).params).toEqual({ status: "400", code: "" });
    expect(pushErrorText(e).params).toEqual({ status: "400", code: "" });
    expect(safeError(new TypeError("token abc"))).toBe("TypeError");
    expect(safeError({ token: "x" })).toBe("unknown");
  });
});

describe("disable while another operation is in flight", () => {
  const settle = async () => {
    expect(prefs()).toMatchObject({ enabled: false });
    expect(await current()).toEqual([]);
    expect(c.gw.subs.size).toBe(0);
    expect(c.pm.subscription).toBeNull();
  };

  it("Enable's create held at the gateway", async () => {
    const prepared = await prepare();
    const held = c.gw.hold("POST /subscriptions");
    const enabling = enablePush(c.env, {
      prepared,
      gatewayInput: c.gw.origin,
      account: c.signer.pubkey,
      requestPermission: async () => "granted",
    });
    await held.reached;
    const disabling = disablePush(c.env, c.signer.pubkey);
    expect(prefs().enabled).toBe(false); // intent recorded before waiting
    held.release();
    await expect(enabling).rejects.toMatchObject({ reason: "cancelled" });
    await disabling;
    await settle();
  });

  it("start-up endpoint replacement held at the gateway", async () => {
    await enable();
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    const held = c.gw.hold("PUT /subscriptions/");
    const starting = upkeep();
    await held.reached;
    const disabling = disablePush(c.env, c.signer.pubkey);
    held.release();
    expect((await starting).outcome).toBe("disabled");
    await disabling;
    await settle();
  });

  it("repair's re-create held at the gateway", async () => {
    await enable();
    for (const r of await c.store.listRecords()) {
      await c.store.deleteRecord(r.gateway, r.sub, r.to);
    }
    const held = c.gw.hold("POST /subscriptions");
    const repairing = repair();
    await held.reached;
    const disabling = disablePush(c.env, c.signer.pubkey);
    held.release();
    await expect(repairing).rejects.toMatchObject({ reason: "cancelled" });
    await disabling;
    // The gateway's own copy (re-created at the same endpoint) is deleted too.
    await settle();
  });

  it("a settings read finishing after disable does not restore prefs", async () => {
    await enable();
    const held = c.gw.hold("GET /subscriptions/");
    const reading = readPushSettings(c.env, c.signer.pubkey);
    await held.reached;
    const disabling = disablePush(c.env, c.signer.pubkey);
    held.release();
    await expect(reading).rejects.toMatchObject({ reason: "cancelled" });
    await disabling;
    await settle();
  });
});

/** A deferred value (resolved by the test). */
const deferred = <T>() => {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

describe("Enable resuming after a completed Disable (M1)", () => {
  const settle = async () => {
    expect(prefs()).toMatchObject({ enabled: false });
    expect(await current()).toEqual([]);
    expect(c.gw.subs.size).toBe(0);
    expect(c.pm.subscription).toBeNull();
  };

  const startEnable = async (
    requestPermission: () => Promise<string> = async () => "granted",
  ) =>
    enablePush(c.env, {
      prepared: await prepare(),
      gatewayInput: c.gw.origin,
      account: c.signer.pubkey,
      categories: ["reply"],
      requestPermission,
    });

  it("held at permission: no subscribe and no create", async () => {
    const permission = deferred<string>();
    const enabling = startEnable(() => permission.promise);
    await new Promise((r) => setTimeout(r, 0));
    await disablePush(c.env, c.signer.pubkey); // fully done before Enable resumes
    permission.resolve("granted");
    await expect(enabling).rejects.toMatchObject({ reason: "cancelled" });
    expect(c.pm.subscribes).toBe(0);
    expect(gatewayCalls()).toEqual([]);
    await settle();
  });

  it("held at PushManager.subscribe: the new subscription is dropped, no create", async () => {
    const held = c.pm.holdSubscribe();
    const enabling = startEnable();
    await held.reached;
    await disablePush(c.env, c.signer.pubkey);
    held.release();
    await expect(enabling).rejects.toMatchObject({ reason: "cancelled" });
    expect(c.pm.subscribes).toBe(1);
    expect(gatewayCalls()).toEqual([]);
    await settle();
  });

  it("a create that lands after Disable (tab without Web Locks) is deleted by Enable", async () => {
    const held = c.gw.hold("POST /subscriptions");
    const enabling = startEnable();
    await held.reached;
    // Another tab with its own lock: Disable finishes while the create is in flight.
    await disablePush({ ...c.env, lock: localLock() }, c.signer.pubkey);
    expect(prefs().enabled).toBe(false);
    held.release();
    await expect(enabling).rejects.toMatchObject({ reason: "cancelled" });
    expect(c.gw.calls.filter((k) => k.startsWith("DELETE "))).toHaveLength(1);
    await settle();
  });

  it("another account's current record keeps the browser subscription", async () => {
    // Another account registered on this browser earlier (current record, same endpoint).
    const other = testSigner();
    const mine = c.signer;
    c.signer = other;
    await enable();
    const otherEndpoint = c.pm.subscription?.endpoint;
    c.signer = mine;
    const held = c.gw.hold("POST /subscriptions");
    const enabling = startEnable();
    await held.reached;
    // A Disable elsewhere bumped the epoch; mine lands afterwards.
    savePushPrefs(c.storage, { ...prefs(), epoch: (prefs().epoch ?? 0) + 1 });
    held.release();
    await expect(enabling).rejects.toMatchObject({ reason: "cancelled" });
    expect(c.gw.calls.filter((k) => k.startsWith("DELETE "))).toHaveLength(1);
    expect(c.pm.subscription?.endpoint).toBe(otherEndpoint);
    expect((await current()).map((r) => r.to)).toEqual([other.pubkey]);
    expect([...c.gw.subs.values()].map((x) => x.pubkey)).toEqual([
      other.pubkey,
    ]);
  });
});

describe("Enable is bound to the confirmed account (M2)", () => {
  const nothingRegistered = async () => {
    expect(c.gw.calls.filter((k) => k.startsWith("POST "))).toEqual([]);
    expect(c.gw.subs.size).toBe(0);
    expect(await current()).toEqual([]);
    expect(prefs().enabled).toBe(false);
    expect(c.pm.subscription).toBeNull();
  };

  const enableWith = (
    prepared: Awaited<ReturnType<typeof prepare>>,
    requestPermission: () => Promise<string> = async () => "granted",
    currentAccount?: () => string,
  ) =>
    enablePush(c.env, {
      prepared,
      gatewayInput: c.gw.origin,
      account: prepared.account,
      ...(currentAccount ? { currentAccount } : {}),
      categories: ["reply", "dm"],
      requestPermission,
    });

  it("signer switched after Load (selected account unchanged): refused before PushManager", async () => {
    const prepared = await prepare();
    c.signer = testSigner(); // nostr-login switched; lumiSetting still the old account
    await expect(enableWith(prepared)).rejects.toMatchObject({
      reason: "account",
    });
    expect(c.pm.subscribes).toBe(0);
    await nothingRegistered();
  });

  it("signer switched while the permission prompt is open: no subscribe", async () => {
    const prepared = await prepare();
    const permission = deferred<string>();
    const enabling = enableWith(prepared, () => permission.promise);
    await new Promise((r) => setTimeout(r, 0));
    c.signer = testSigner();
    permission.resolve("granted");
    await expect(enabling).rejects.toMatchObject({ reason: "account" });
    expect(c.pm.subscribes).toBe(0);
    await nothingRegistered();
  });

  it("signer switched during subscribe: no create, the subscription is dropped", async () => {
    const prepared = await prepare();
    const held = c.pm.holdSubscribe();
    const enabling = enableWith(prepared);
    await held.reached;
    c.signer = testSigner();
    held.release();
    await expect(enabling).rejects.toMatchObject({ reason: "account" });
    await nothingRegistered();
  });

  it("logged-in account changed during Enable: refused", async () => {
    const prepared = await prepare();
    let now = prepared.account;
    const permission = deferred<string>();
    const enabling = enableWith(
      prepared,
      () => permission.promise,
      () => now,
    );
    await new Promise((r) => setTimeout(r, 0));
    now = testSigner().pubkey;
    permission.resolve("granted");
    await expect(enabling).rejects.toMatchObject({ reason: "stale" });
    expect(c.pm.subscribes).toBe(0);
    await nothingRegistered();
  });

  it("a signer that reports the account but signs as another is refused before sending", async () => {
    const prepared = await prepare();
    const account = c.signer.pubkey;
    const otherSk = generateSecretKey();
    c.signer = {
      pubkey: account,
      getPublicKey: async () => account,
      signEvent: async (t) => finalizeEvent(t, otherSk),
    };
    await expect(enableWith(prepared)).rejects.toMatchObject({
      reason: "account",
    });
    await nothingRegistered();
  });

  it("boundSigner checks the key and the signature of every signed event", async () => {
    const a = testSigner();
    const bound = boundSigner(a, a.pubkey);
    const t = { kind: 27235, tags: [], content: "", created_at: 1 };
    expect(await bound.getPublicKey()).toBe(a.pubkey);
    expect((await bound.signEvent(t)).pubkey).toBe(a.pubkey);
    const forged = boundSigner(
      {
        ...a,
        signEvent: async (x) => ({ ...(await a.signEvent(x)), content: "x" }),
      },
      a.pubkey,
    );
    await expect(forged.signEvent(t)).rejects.toMatchObject({
      reason: "account",
    });
    await expect(
      boundSigner(testSigner(), a.pubkey).getPublicKey(),
    ).rejects.toMatchObject({ reason: "account" });
  });
});

describe("create only for the subscription the browser still holds (M3)", () => {
  it("Enable in tab B while tab A's Disable DELETE is pending: retry, nothing committed", async () => {
    await enable();
    const oldEndpoint = c.pm.subscription?.endpoint;
    // Tab A: Disable, held at the gateway DELETE (it owns the shared lock).
    const held = c.gw.hold("DELETE /subscriptions/");
    const disabling = disablePush(c.env, c.signer.pubkey);
    await held.reached;
    // Tab B (same origin: same push manager, prefs and lock): Load and Enable under the
    // new epoch. Its subscribe returns the old endpoint, which A is about to remove.
    const prepared = await prepare();
    const enabling = enablePush(c.env, {
      prepared,
      gatewayInput: c.gw.origin,
      account: c.signer.pubkey,
      requestPermission: async () => "granted",
    });
    await new Promise((r) => setTimeout(r, 0));
    held.release();
    await disabling;
    await expect(enabling).rejects.toMatchObject({ reason: "retry" });
    expect(pushErrorText(new PushFlowError("retry")).key).toBe(
      "push.error.retry",
    );
    // Consistent: off locally, nothing at the gateway, no browser subscription, and the
    // removed endpoint was never sent again.
    expect(prefs().enabled).toBe(false);
    expect(c.pm.subscription).toBeNull();
    expect(c.gw.subs.size).toBe(0);
    expect(await current()).toEqual([]);
    expect(c.gw.calls.filter((k) => k === "POST /subscriptions")).toHaveLength(
      1,
    );
    expect(oldEndpoint).toBeDefined();
    // A fresh tap then works with a new endpoint.
    const again = await enable();
    expect(again.prefs.endpoint).toBe(c.pm.subscription?.endpoint);
    expect(again.prefs.endpoint).not.toBe(oldEndpoint);
  });

  it("a subscription replaced with other keys meanwhile: retry, no create", async () => {
    const prepared = await prepare();
    // Another operation owns the lock while Enable subscribes ...
    const lock = localLock();
    const release = deferred<void>();
    const owner = lock(() => release.promise);
    const enabling = enablePush(
      { ...c.env, lock },
      {
        prepared,
        gatewayInput: c.gw.origin,
        account: c.signer.pubkey,
        requestPermission: async () => "granted",
      },
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(c.pm.subscription).not.toBeNull();
    // ... and the browser subscription is replaced (same endpoint origin, new keys).
    const key = new Uint8Array(c.pm.subscription!.options.applicationServerKey);
    await c.pm.subscription!.unsubscribe();
    await c.pm.subscribe({ applicationServerKey: key });
    release.resolve();
    await owner;
    await expect(enabling).rejects.toMatchObject({ reason: "retry" });
    expect(c.gw.calls.filter((k) => k.startsWith("POST "))).toEqual([]);
    expect(c.gw.subs.size).toBe(0);
    expect(prefs().enabled).toBe(false);
  });
});

describe("Repair is bound to the registered account (M4)", () => {
  const loseRecord = async () => {
    for (const r of await c.store.listRecords()) {
      await c.store.deleteRecord(r.gateway, r.sub, r.to);
    }
  };

  it("signer switches A→B while metadata loads: no create for B, refused", async () => {
    await enable(["reply", "dm"]);
    await loseRecord();
    const a = c.signer.pubkey;
    const before = c.gw.calls.length;
    const held = c.gw.hold("GET /.well-known");
    const repairing = repair();
    await held.reached; // the first account check has passed
    c.signer = testSigner(); // B
    held.release();
    await expect(repairing).rejects.toMatchObject({ reason: "account" });
    expect(
      c.gw.calls.slice(before).filter((k) => k.startsWith("POST ")),
    ).toEqual([]);
    expect([...c.gw.subs.values()].map((s) => s.pubkey)).toEqual([a]);
    expect(await c.store.listRecords()).toEqual([]);
    expect(prefs()).toMatchObject({ enabled: true, account: a });
  });

  it("logged-in account changes during Repair: refused before any change", async () => {
    await enable();
    await loseRecord();
    let now = c.signer.pubkey;
    const before = c.gw.calls.length;
    const held = c.gw.hold("GET /.well-known");
    const repairing = repairPush(c.env, c.signer.pubkey, () => now);
    await held.reached;
    now = testSigner().pubkey;
    c.pm.calls = 0;
    held.release();
    await expect(repairing).rejects.toMatchObject({ reason: "account" });
    expect(c.pm.calls).toBe(0);
    expect(
      c.gw.calls.slice(before).filter((k) => k.startsWith("POST ")),
    ).toEqual([]);
  });

  it("a signer reporting A but signing as B: Repair sends no create", async () => {
    await enable();
    await loseRecord();
    const a = c.signer.pubkey;
    const otherSk = generateSecretKey();
    c.signer = {
      pubkey: a,
      getPublicKey: async () => a,
      signEvent: async (t) => finalizeEvent(t, otherSk),
    };
    const before = c.gw.calls.length;
    await expect(repair()).rejects.toMatchObject({ reason: "account" });
    expect(
      c.gw.calls.slice(before).filter((k) => k.startsWith("POST ")),
    ).toEqual([]);
    expect(await c.store.listRecords()).toEqual([]);
  });
});

describe("padded VAPID key in the gateway metadata (M5)", () => {
  it("Enable commits and a create-based Repair works", async () => {
    c.gw.vapid = `${c.gw.vapid}=`; // a valid key with base64 padding
    const { prefs: p, settings } = await enable();
    expect(c.gw.calls.filter((k) => k === "POST /subscriptions")).toHaveLength(
      1,
    );
    expect(settings.status).toBe("active");
    expect(p).toMatchObject({
      enabled: true,
      endpoint: c.pm.subscription?.endpoint,
    });
    for (const r of await c.store.listRecords()) {
      await c.store.deleteRecord(r.gateway, r.sub, r.to);
    }
    expect(await repair()).toBe("created");
    expect(prefs()).toMatchObject({
      enabled: true,
      endpoint: c.pm.subscription?.endpoint,
    });
    expect(await current()).toHaveLength(1);
  });
});
