/**
 * The private mute feed (`./privateMutes`) on the kit's fake gateway with private mutes on
 * (its own throwaway key): nothing private is sent before the opt-in; the opt-in sends the
 * private p tags of lumilumi's kind 10000 (NIP-44 or NIP-04 content); a changed content is
 * sent again, an unchanged one is not decrypted again (also after a reload); a list that
 * cannot be decrypted sends nothing; a signer with UI is not asked without the user.
 */
import {
  createFakeGateway,
  createTestPush,
  fakeSigner,
} from "@nostr-push/sdk/testing";
import type { SignerPresenceState } from "@nostr-push/sdk/manager/core";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import { verifyEvent } from "nostr-tools/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetPrivateTags, rememberPrivateTags } from "./privateMuteCache";
import {
  type Decrypter,
  PrivateMuteFeeder,
  privateTags,
  SENT_KEY,
} from "./privateMutes";

const pk = () => getPublicKey(generateSecretKey());
const [B, C, D] = [pk(), pk(), pk()];
const ONE = /^\/v1\/subscriptions\/[^/]+$/;

class Mem {
  map = new Map<string, string>();
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
  removeItem = (k: string) => void this.map.delete(k);
}

/** The user's key, signer (NIP-44 encrypt for the SDK) and decrypter (counting calls). */
const user = (opts: { failDecrypt?: boolean } = {}) => {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const self = nip44.getConversationKey(sk, pubkey);
  const decrypts = { n: 0 };
  const decrypter: Decrypter = {
    nip44: {
      decrypt: async (_pk, content) => {
        decrypts.n++;
        if (opts.failDecrypt) {
          throw new Error("declined");
        }
        return nip44.decrypt(content, self);
      },
    },
    nip04: {
      decrypt: async (peer, content) => {
        decrypts.n++;
        if (opts.failDecrypt) {
          throw new Error("declined");
        }
        return nip04.decrypt(sk, peer, content);
      },
    },
  };
  const signer = Object.assign(fakeSigner({ secretKey: sk }), {
    nip44: {
      encrypt: async (to: string, text: string) =>
        nip44.encrypt(text, nip44.getConversationKey(sk, to)),
    },
  });
  /** A kind 10000 as lumilumi writes it: private tags in NIP-44 (or NIP-04) content. */
  const muteList = (
    at: number,
    priv: string[][],
    pub: string[][] = [],
    scheme: "nip44" | "nip04" = "nip44",
  ) =>
    finalizeEvent(
      {
        kind: 10000,
        created_at: at,
        tags: pub,
        content:
          priv.length === 0
            ? ""
            : scheme === "nip44"
              ? nip44.encrypt(JSON.stringify(priv), self)
              : nip04.encrypt(sk, pubkey, JSON.stringify(priv)),
      },
      sk,
    );
  return { sk, pubkey, signer, decrypter, decrypts, muteList };
};

const setup = async (
  opts: {
    failDecrypt?: boolean;
    presence?: SignerPresenceState;
    auto?: boolean;
    storage?: Mem;
  } = {},
) => {
  const gsk = generateSecretKey();
  const gateway = createFakeGateway({
    privateMutes: {
      pubkey: getPublicKey(gsk),
      decrypt: (payload, sender) =>
        nip44.decrypt(payload, nip44.getConversationKey(gsk, sender)),
    },
  });
  const u = user(opts);
  const t = createTestPush({
    gateway,
    signer: u.signer,
    options: {
      verifier: verifyEvent,
      presence: { state: () => opts.presence ?? "silent" },
      listen: { serviceWorkerMessages: false, coldTap: false },
    },
  });
  await t.push.start();
  await t.push.setAccount(u.pubkey);
  expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
  const storage = opts.storage ?? new Mem();
  let auto = opts.auto ?? true;
  const make = () =>
    new PrivateMuteFeeder(t.push, {
      account: () => u.pubkey,
      auto: () => auto,
      signer: () => u.decrypter,
      storage: () => storage,
      now: () => 1_000,
    });
  const feeder = make();
  const held = () => gateway.privateMutes(t.push.state.applied!.id);
  const patches = () =>
    (gateway.bodies("PATCH", ONE) as { private_mutes?: unknown }[]).filter(
      (b) => "private_mutes" in b,
    );
  return {
    t,
    gateway,
    u,
    feeder,
    make,
    held,
    patches,
    storage,
    setAuto: (v: boolean) => (auto = v),
  };
};

afterEach(() => forgetPrivateTags());

describe("privateTags", () => {
  it("reads NIP-44 and NIP-04 content; none is []; unreadable is undefined", async () => {
    const u = user();
    expect(await privateTags(u.decrypter, u.muteList(1, [["p", B]]))).toEqual([
      ["p", B],
    ]);
    expect(
      await privateTags(u.decrypter, u.muteList(2, [["p", C]], [], "nip04")),
    ).toEqual([["p", C]]);
    expect(await privateTags(u.decrypter, u.muteList(3, []))).toEqual([]);
    const bad = user({ failDecrypt: true });
    expect(
      await privateTags(bad.decrypter, bad.muteList(1, [["p", B]])),
    ).toBeUndefined();
    expect(await privateTags(undefined, u.muteList(4, [["p", D]]))).toBeUndefined();
  });

  it("uses what lumilumi decrypted or encrypted in this page, without the signer", async () => {
    const u = user();
    const list = u.muteList(1, [["p", B]]);
    rememberPrivateTags(list.content, [["p", B]]);
    expect(await privateTags(u.decrypter, list, false)).toEqual([["p", B]]);
    expect(u.decrypts.n).toBe(0);
    // Not a tag array: not remembered.
    rememberPrivateTags("x", { p: B });
    expect(await privateTags(undefined, { ...list, content: "x" }, false)).toBeUndefined();
  });
});

describe("PrivateMuteFeeder on the fake gateway", () => {
  it("opt-in off: nothing private is sent, also from Sync now", async () => {
    const { t, feeder, u, held, patches } = await setup();
    expect(t.push.state.gateway?.privateMutes).toBe(true);
    expect(t.push.state.privateMutes).toMatchObject({ on: false });
    await feeder.offer(u.muteList(100, [["p", B]]));
    expect(await feeder.sync([u.muteList(200, [["p", C]])])).toBeUndefined();
    expect(held()).toBeNull();
    expect(patches()).toEqual([]);
    expect(u.decrypts.n).toBe(0);
    t.push.dispose();
  });

  it("opt-in sends the private p tags only; NIP-04 content too", async () => {
    const { t, feeder, u, held } = await setup();
    const list = u.muteList(100, [["p", B], ["word", "x"], ["t", "y"]], [["p", D]]);
    expect(await feeder.optIn([list])).toMatchObject({ ok: true });
    expect(held()).toEqual([B]);
    expect(t.push.state.privateMutes).toMatchObject({ on: true, held: true, stale: false });
    expect(feeder.view.last).toEqual({ at: 1_000, result: "sent" });
    // Another client wrote NIP-04 content: decrypted with nip04.
    await feeder.offer(u.muteList(200, [["p", C]], [], "nip04"));
    expect(held()).toEqual([C]);
    t.push.dispose();
  });

  it("a changed content is sent again; the same content is not decrypted or sent again", async () => {
    const { t, feeder, u, held, patches } = await setup();
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    expect(u.decrypts.n).toBe(1);
    // lumilumi muted C: it decrypted (or encrypted) the new content itself.
    const next = u.muteList(200, [["p", B], ["p", C]]);
    rememberPrivateTags(next.content, [["p", B], ["p", C]]);
    await feeder.offer(next);
    expect(held()).toEqual([B, C]);
    expect(u.decrypts.n).toBe(1);
    // A public-only change keeps the content: no decrypt, no send.
    const count = patches().length;
    await feeder.offer({ ...next, id: "f".repeat(64), created_at: 300, tags: [["p", D]] });
    expect(patches().length).toBe(count);
    expect(u.decrypts.n).toBe(1);
    // An older list is ignored.
    await feeder.offer(u.muteList(50, [["p", D]]));
    expect(held()).toEqual([B, C]);
    t.push.dispose();
  });

  it("after a reload the sent content is not decrypted again", async () => {
    const { t, feeder, make, u, held, patches } = await setup();
    const list = u.muteList(100, [["p", B]]);
    await feeder.optIn([list]);
    forgetPrivateTags();
    const count = patches().length;
    const decrypts = u.decrypts.n;
    await make().offer(list);
    expect(u.decrypts.n).toBe(decrypts);
    expect(patches().length).toBe(count);
    expect(held()).toEqual([B]);
    t.push.dispose();
  });

  it("after a reload an older list than the one sent is not decrypted or sent", async () => {
    const { t, feeder, make, u, held, patches } = await setup();
    const stored = u.muteList(100, [["p", B]]);
    await feeder.optIn([stored]);
    // "Sync now" sent a newer list from the relays; lumilumi's store still has the old one.
    const newer = u.muteList(200, [["p", C]]);
    expect(await feeder.sync([newer])).toMatchObject({ result: "sent" });
    forgetPrivateTags();
    const count = patches().length;
    const decrypts = u.decrypts.n;
    const reloaded = make();
    await reloaded.offer(stored);
    expect(u.decrypts.n).toBe(decrypts);
    expect(patches().length).toBe(count);
    expect(reloaded.view.pending).toBe(false);
    expect(held()).toEqual([C]);
    t.push.dispose();
  });

  it("a list that cannot be decrypted sends nothing and keeps what the gateway has", async () => {
    const bad = await setup({ failDecrypt: true });
    expect(await bad.feeder.optIn([bad.u.muteList(100, [["p", B]])])).toEqual({
      ok: false,
      decryptFailed: true,
    });
    expect(bad.t.push.state.privateMutes?.on).toBe(false);
    expect(bad.patches()).toEqual([]);
    expect(bad.feeder.view.last).toEqual({ at: 1_000, result: "decryptFailed" });
    bad.t.push.dispose();

    // Opted in, then a new list fails to decrypt: the old list stays at the gateway.
    const { t, feeder, u, held } = await setup();
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    u.decrypter.nip44!.decrypt = async () => {
      throw new Error("declined");
    };
    await feeder.offer(u.muteList(200, [["p", C]]));
    expect(held()).toEqual([B]);
    expect(feeder.view.last?.result).toBe("decryptFailed");
    t.push.dispose();
  });

  it("a signer with UI is not asked automatically: pending until Sync now", async () => {
    const { t, feeder, u, held } = await setup({ presence: "interactive" });
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    const decrypts = u.decrypts.n;
    const changed = u.muteList(200, [["p", C]]);
    await feeder.offer(changed);
    expect(u.decrypts.n).toBe(decrypts);
    expect(feeder.view.pending).toBe(true);
    expect(held()).toEqual([B]);
    expect(await feeder.sync([changed])).toEqual({ at: 1_000, result: "sent" });
    expect(held()).toEqual([C]);
    expect(feeder.view.pending).toBe(false);
    t.push.dispose();
  });

  it("auto sync off: only Sync now sends", async () => {
    const { t, feeder, u, held, setAuto } = await setup();
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    setAuto(false);
    const changed = u.muteList(200, [["p", C]]);
    await feeder.offer(changed);
    expect(held()).toEqual([B]);
    await feeder.sync([]);
    expect(held()).toEqual([C]);
    t.push.dispose();
  });

  it("opt-out clears the list at the gateway", async () => {
    const { t, feeder, u, held, storage } = await setup();
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    expect(storage.map.has(SENT_KEY)).toBe(true);
    expect((await feeder.optOut()).ok).toBe(true);
    expect(held()).toBeNull();
    expect(t.push.state.privateMutes).toMatchObject({ on: false, clearing: false });
    // Off again: changes are not sent.
    await feeder.offer(u.muteList(200, [["p", C]]));
    expect(held()).toBeNull();
    t.push.dispose();
  });

  it("an empty private part clears the gateway's list but stays opted in", async () => {
    const { t, feeder, u, held } = await setup();
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    await feeder.offer(u.muteList(200, [], [["p", B]]));
    expect(held()).toBeNull();
    expect(t.push.state.privateMutes?.on).toBe(true);
    t.push.dispose();
  });

  it("opt-in without any mute list: an empty list, said as such", async () => {
    const { t, feeder, held } = await setup();
    expect(await feeder.optIn([])).toEqual({ ok: true, noList: true });
    expect(t.push.state.privateMutes?.on).toBe(true);
    expect(held()).toBeNull();
    t.push.dispose();
  });

  it("another account's list is ignored", async () => {
    const { t, feeder, u, held } = await setup();
    await feeder.optIn([u.muteList(100, [["p", B]])]);
    const other = user();
    await feeder.offer(other.muteList(200, [["p", C]]));
    expect(held()).toEqual([B]);
    expect(await vi.waitFor(() => feeder.view.last)).toMatchObject({ result: "sent" });
    t.push.dispose();
  });
});
