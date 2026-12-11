/**
 * Races and repeats of the private mute feed (`./privateMutes`), from review r1: an account
 * switch during a decrypt, an older list after a reload, two tabs with different lists and a
 * slow gateway, a cached array changed by lumilumi, a declined prompt, a decrypt that never
 * answers, two accounts on one device. On the kit's fake gateway with private mutes.
 */
import {
  createFakeGateway,
  createTestPush,
  fakeSigner,
} from "@nostr-push/sdk/testing";
import type { NostrPush } from "@nostr-push/sdk/manager/core";
import type { FakeSigner } from "@nostr-push/sdk/testing";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import * as nip44 from "nostr-tools/nip44";
import { verifyEvent } from "nostr-tools/pure";
import { afterEach, describe, expect, it } from "vitest";
import {
  forgetPrivateTags,
  knownPrivateTags,
  rememberPrivateTags,
} from "./privateMuteCache";
import {
  type Decrypter,
  PrivateMuteFeeder,
} from "./privateMutes";

const pk = () => getPublicKey(generateSecretKey());
const [B, C, D] = [pk(), pk(), pk()];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Mem {
  map = new Map<string, string>();
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
  removeItem = (k: string) => void this.map.delete(k);
}

const user = () => {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const self = nip44.getConversationKey(sk, pubkey);
  const decrypts = { n: 0 };
  const encrypts = { n: 0, reject: false };
  const decrypter: Decrypter = {
    nip44: {
      decrypt: async (_pk, content) => {
        decrypts.n++;
        return nip44.decrypt(content, self);
      },
    },
  };
  const signer = Object.assign(fakeSigner({ secretKey: sk }), {
    nip44: {
      encrypt: async (to: string, text: string) => {
        encrypts.n++;
        if (encrypts.reject) throw new Error("declined");
        return nip44.encrypt(text, nip44.getConversationKey(sk, to));
      },
    },
  });
  const muteList = (at: number, priv: string[][]) =>
    finalizeEvent(
      {
        kind: 10000,
        created_at: at,
        tags: [],
        content: priv.length ? nip44.encrypt(JSON.stringify(priv), self) : "",
      },
      sk,
    );
  return { sk, pubkey, signer, decrypter, decrypts, encrypts, muteList };
};

const newGateway = () => {
  const gsk = generateSecretKey();
  return createFakeGateway({
    privateMutes: {
      pubkey: getPublicKey(gsk),
      decrypt: (payload, sender) =>
        nip44.decrypt(payload, nip44.getConversationKey(gsk, sender)),
    },
  });
};

const opts = (presence: "silent" | "interactive") => ({
  verifier: verifyEvent,
  presence: { state: () => presence },
  listen: { serviceWorkerMessages: false, coldTap: false },
});

const one = async (presence: "silent" | "interactive" = "silent") => {
  const gateway = newGateway();
  const u = user();
  const t = createTestPush({ gateway, signer: u.signer, options: opts(presence) });
  await t.push.start();
  await t.push.setAccount(u.pubkey);
  expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
  const storage = new Mem();
  const make = () =>
    new PrivateMuteFeeder(t.push, {
      account: () => u.pubkey,
      auto: () => true,
      signer: () => u.decrypter,
      storage: () => storage,
    });
  const held = () => gateway.privateMutes(t.push.state.applied!.id);
  return { t, gateway, u, storage, make, held };
};

/** The wiring of listSync.ts (as there): state key change -> offer the page's mute store. */
const wire = (push: NostrPush, feeder: PrivateMuteFeeder, store: () => unknown) => {
  let seen = "";
  push.subscribe((s) => {
    const pm = s.privateMutes;
    const now = `${s.account ?? ""} ${s.status} ${pm?.on} ${pm?.stale} ${s.signer}`;
    if (now !== seen) {
      seen = now;
      void feeder.offer(store());
    }
  });
};

afterEach(() => forgetPrivateTags());

/** One signer object that follows the account the test switches to. */
const switching = (first: ReturnType<typeof user>) => {
  let current = first;
  const signer = {
    getPublicKey: () => current.signer.getPublicKey(),
    signEvent: (e: Parameters<typeof first.signer.signEvent>[0]) => current.signer.signEvent(e),
    nip44: { encrypt: (to: string, text: string) => current.signer.nip44.encrypt(to, text) },
  } as unknown as FakeSigner;
  return { signer, use: (u: typeof first) => (current = u), get current() { return current; } };
};

/** Two accounts with notifications on, on one device; `switchTo` changes both logins. */
const twoAccounts = async () => {
  const gateway = newGateway();
  const a = user();
  const b = user();
  const sw = switching(a);
  const t = createTestPush({ gateway, signer: sw.signer, options: opts("silent") });
  await t.push.start();
  const login = { account: a.pubkey };
  const switchTo = async (x: typeof a) => {
    sw.use(x);
    login.account = x.pubkey;
    await t.push.setAccount(x.pubkey);
  };
  await switchTo(a);
  expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
  const aSub = t.push.state.applied!.id;
  await switchTo(b);
  expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
  const bSub = t.push.state.applied!.id;
  return { gateway, a, b, sw, t, login, switchTo, aSub, bSub };
};

afterEach(() => forgetPrivateTags());

describe("private mute feed: races and repeats", () => {
  it("an account switch during the opt-in decrypt opts nothing in for the other account", async () => {
    const { gateway, a, b, t, login, switchTo, bSub } = await twoAccounts();
    await switchTo(a);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const feeder = new PrivateMuteFeeder(t.push, {
      account: () => login.account,
      auto: () => true,
      signer: () => ({
        nip44: {
          decrypt: async (p, c) => {
            await gate;
            return a.decrypter.nip44!.decrypt(p, c);
          },
        },
      }),
      storage: () => new Mem(),
    });
    const done = feeder.optIn([a.muteList(100, [["p", D]])]);
    await sleep(20);
    await switchTo(b);
    release();
    expect(await done).toMatchObject({ ok: false, reason: "accountMismatch" });
    expect(t.push.state.privateMutes?.on).toBe(false);
    expect(gateway.privateMutes(bSub)).toBeNull();
    // Asked for an account that is no longer logged in: nothing.
    expect(await feeder.optIn([], a.pubkey)).toMatchObject({ ok: false });
    t.push.dispose();
  });

  it("an account switch during an automatic decrypt does not send A's list to B", async () => {
    const { gateway, a, b, sw, t, login, switchTo, bSub } = await twoAccounts();
    let gate: Promise<void> = Promise.resolve();
    const storage = new Mem();
    const feeder = new PrivateMuteFeeder(t.push, {
      account: () => login.account,
      auto: () => true,
      signer: () => {
        const who = sw.current;
        return {
          nip44: {
            decrypt: async (p, c) => {
              await gate;
              return who.decrypter.nip44!.decrypt(p, c);
            },
          },
        };
      },
      storage: () => storage,
    });
    await feeder.optIn([b.muteList(100, [["p", C]])]);
    expect(gateway.privateMutes(bSub)).toEqual([C]);
    await switchTo(a);
    await feeder.optIn([a.muteList(100, [["p", B]])]);
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const done = feeder.offer(a.muteList(200, [["p", D]]));
    await sleep(20);
    await switchTo(b);
    release();
    await done;
    expect(gateway.privateMutes(bSub)).toEqual([C]);
    t.push.dispose();
  });

  it("a send cancelled by an account switch at the encrypt prompt is sent again back on A", async () => {
    const { gateway, a, b, sw, t, login, switchTo, aSub } = await twoAccounts();
    const feeder = new PrivateMuteFeeder(t.push, {
      account: () => login.account,
      auto: () => true,
      signer: () => sw.current.decrypter,
      storage: () => new Mem(),
    });
    await switchTo(a);
    await feeder.optIn([a.muteList(100, [["p", B]])]);
    // A's encrypt prompt waits; the user switches to B meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const encrypt = a.signer.nip44.encrypt;
    a.signer.nip44.encrypt = async (to, text) => {
      await gate;
      return encrypt(to, text);
    };
    const next = a.muteList(200, [["p", C]]);
    const done = feeder.offer(next);
    await sleep(20);
    await switchTo(b);
    release();
    await done;
    a.signer.nip44.encrypt = encrypt;
    expect(gateway.privateMutes(aSub)).toEqual([B]);
    await switchTo(a);
    await feeder.offer(next);
    expect(gateway.privateMutes(aSub)).toEqual([C]);
    t.push.dispose();
  });

  it("after Sync now sent a newer list, a reload does not send the older stored one", async () => {
    const { t, u, make, held } = await one();
    const older = u.muteList(100, [["p", B]]);
    const newer = u.muteList(200, [["p", B], ["p", C]]);
    const f1 = make();
    await f1.optIn([older]);
    await f1.sync([newer, older]);
    expect(held()).toEqual([B, C]);
    forgetPrivateTags();
    const before = u.decrypts.n;
    const g = make();
    await g.offer(older);
    expect(held()).toEqual([B, C]);
    expect(u.decrypts.n).toBe(before);
    expect(g.view.pending).toBe(false);
    t.push.dispose();
  });

  it("two tabs with different lists and a slow gateway do not send to each other", async () => {
    const gateway = newGateway();
    const latency = { fetch: gateway.fetch };
    const viaLatency: typeof fetch = (i, n) => latency.fetch(i, n);
    const u = user();
    const storage = new Mem();
    const t1 = createTestPush({ gateway, signer: u.signer, options: { ...opts("silent"), platform: { fetch: viaLatency } } });
    const t2 = createTestPush({
      gateway,
      signer: u.signer,
      store: t1.store,
      pushManager: t1.pushManager,
      notification: t1.notification,
      locks: t1.locks,
      channels: t1.channels,
      clock: t1.clock,
      options: { ...opts("silent"), platform: { fetch: viaLatency } },
    });
    for (const t of [t1, t2]) {
      await t.push.start();
      await t.push.setAccount(u.pubkey);
    }
    expect((await t1.push.enable({ categories: ["mention"] })).ok).toBe(true);
    await sleep(50);
    const real = gateway.fetch;
    latency.fetch = async (input, init) => {
      if ((init?.method ?? (input as Request)?.method) === "PATCH") await sleep(50);
      return real(input, init);
    };
    const mk = (push: NostrPush) =>
      new PrivateMuteFeeder(push, {
        account: () => u.pubkey,
        auto: () => true,
        signer: () => u.decrypter,
        storage: () => storage,
      });
    const old = u.muteList(100, [["p", B]]);
    let s1: unknown = old;
    const f1 = mk(t1.push);
    const f2 = mk(t2.push);
    wire(t1.push, f1, () => s1);
    wire(t2.push, f2, () => old);
    await f1.optIn([old]);
    await sleep(200);
    const id = t1.push.state.applied!.id;
    expect(gateway.privateMutes(id)).toEqual([B]);
    const next = u.muteList(200, [["p", B], ["p", C]]);
    s1 = next;
    await f1.offer(next);
    await sleep(1000);
    const settled = u.encrypts.n;
    await sleep(1500);
    expect(u.encrypts.n).toBe(settled);
    expect(settled).toBeLessThanOrEqual(4);
    expect(gateway.privateMutes(id)).toEqual([B, C]);
    t1.push.dispose();
    t2.push.dispose();
  }, 20_000);

  it("the cache keeps a copy: lumilumi changing the returned array does not change it", async () => {
    const { t, u, make, held } = await one();
    const list = u.muteList(100, [["p", B]]);
    const returned = [["p", B]];
    rememberPrivateTags(list.content, returned);
    returned.push(["p", C]);
    knownPrivateTags(list.content)!.push(["p", D]);
    expect(knownPrivateTags(list.content)).toEqual([["p", B]]);
    await make().optIn([list]);
    expect(held()).toEqual([B]);
    t.push.dispose();
  });

  it("a declined automatic send is not asked again for the same list", async () => {
    const { t, u, make, held } = await one("interactive");
    const first = u.muteList(100, [["p", B]]);
    let store: unknown = first;
    const feeder = make();
    wire(t.push, feeder, () => store);
    await feeder.optIn([first]);
    await sleep(50);
    expect(held()).toEqual([B]);
    const next = u.muteList(200, [["p", C]]);
    rememberPrivateTags(next.content, [["p", C]]);
    store = next;
    u.encrypts.reject = true;
    const before = u.encrypts.n;
    await feeder.offer(next);
    await sleep(200);
    expect(u.encrypts.n - before).toBe(1);
    expect(feeder.view.last?.result).toBe("failed");
    // "Sync now" asks again.
    u.encrypts.reject = false;
    expect(await feeder.sync([])).toMatchObject({ result: "sent" });
    expect(held()).toEqual([C]);
    t.push.dispose();
  });

  it("a declined opt-in is not asked again at once", async () => {
    const { t, u, make } = await one("silent");
    const list = u.muteList(100, [["p", B]]);
    const feeder = make();
    wire(t.push, feeder, () => list);
    await sleep(20);
    u.encrypts.reject = true;
    await feeder.optIn([list]);
    await sleep(200);
    expect(u.encrypts.n).toBe(1);
    t.push.dispose();
  });

  it("a decrypt that never answers neither blocks the opt-out nor sends later", async () => {
    const { t, u, held, storage } = await one("silent");
    let hang = false;
    const feeder = new PrivateMuteFeeder(t.push, {
      account: () => u.pubkey,
      auto: () => true,
      signer: () => ({
        nip44: {
          decrypt: (p, c) => (hang ? new Promise<string>(() => {}) : u.decrypter.nip44!.decrypt(p, c)),
        },
      }),
      storage: () => storage,
      decryptTimeoutMs: 300,
    });
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    hang = true;
    const pending = feeder.offer(u.muteList(200, [["p", C]]));
    const out = await Promise.race([feeder.optOut().then((o) => o.ok), sleep(500).then(() => "blocked")]);
    expect(out).toBe(true);
    expect(held()).toBeNull();
    await pending;
    expect(feeder.view.last?.result).toBe("decryptFailed");
    expect(held()).toBeNull();
    t.push.dispose();
  });

  it("two accounts keep their own record: switching back neither decrypts nor shows pending", async () => {
    const gateway = newGateway();
    const a = user();
    const b = user();
    const sw = switching(a);
    const t = createTestPush({ gateway, signer: sw.signer, options: opts("interactive") });
    await t.push.start();
    const login = { account: a.pubkey };
    const storage = new Mem();
    const make = () =>
      new PrivateMuteFeeder(t.push, {
        account: () => login.account,
        auto: () => true,
        signer: () => sw.current.decrypter,
        storage: () => storage,
      });
    const f = make();
    const switchTo = async (x: typeof a) => {
      sw.use(x);
      login.account = x.pubkey;
      await t.push.setAccount(x.pubkey);
    };
    const la = a.muteList(100, [["p", B]]);
    const lb = b.muteList(100, [["p", C]]);
    await switchTo(a);
    await t.push.enable({ categories: ["mention"] });
    await f.optIn([la]);
    await switchTo(b);
    await t.push.enable({ categories: ["mention"] });
    await f.optIn([lb]);
    expect(f.view).toMatchObject({ account: b.pubkey });
    await switchTo(a);
    forgetPrivateTags();
    const g = make();
    const before = a.decrypts.n;
    await g.offer(la);
    expect(t.push.state.privateMutes).toMatchObject({ on: true, stale: false });
    expect(g.view.pending).toBe(false);
    expect(a.decrypts.n).toBe(before);
    t.push.dispose();
  });
});
