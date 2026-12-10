/**
 * Feeding the user's lists to the manager (`./lists`): what lumilumi passes to `updateLists`
 * (dedupe, newer replaces older, auto sync off, other accounts), then the same feeder on the
 * kit's fake gateway with lumilumi's verifier: a mute list arrives at the gateway, the follow
 * list only while a category uses "follows".
 */
import { createTestPush, fakeSigner } from "@nostr-push/sdk/testing";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { verifyEvent } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";
import {
  AUTO_SYNC_KEY,
  ListFeeder,
  readAutoSync,
  writeAutoSync,
} from "./lists";

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const other = generateSecretKey();

const list = (kind: number, at: number, key = sk, tags: string[][] = []) =>
  finalizeEvent({ kind, created_at: at, tags, content: "" }, key);

const setup = (opts: { auto?: boolean; account?: string } = {}) => {
  const updateLists = vi.fn(async () => ({ ok: true as const, value: null }));
  let auto = opts.auto ?? true;
  const feeder = new ListFeeder(
    { updateLists },
    { account: () => opts.account ?? pk, auto: () => auto },
  );
  return { feeder, updateLists, setAuto: (v: boolean) => (auto = v) };
};

const sentIds = (fn: ReturnType<typeof setup>["updateLists"]) =>
  fn.mock.calls.map((c) =>
    (c as unknown as [{ id: string }[]])[0].map((e) => e.id),
  );

describe("ListFeeder", () => {
  it("gives each list once (the same event from several stores or relays)", () => {
    const { feeder, updateLists } = setup();
    const mute = list(10000, 100);
    expect(feeder.offer(mute)).toBe(true);
    expect(feeder.offer(mute)).toBe(false);
    expect(feeder.offer({ ...mute })).toBe(false);
    expect(sentIds(updateLists)).toEqual([[mute.id]]);
  });

  it("a newer list replaces the older one; an older one is not given", () => {
    const { feeder, updateLists } = setup();
    const old = list(3, 100);
    const newer = list(3, 200);
    feeder.offer(newer);
    expect(feeder.offer(old)).toBe(false);
    const newest = list(3, 300);
    expect(feeder.offer(newest)).toBe(true);
    expect(sentIds(updateLists)).toEqual([[newer.id], [newest.id]]);
  });

  it("kinds are tracked apart", () => {
    const { feeder, updateLists } = setup();
    feeder.offer(list(3, 500));
    expect(feeder.offer(list(10000, 100))).toBe(true);
    expect(feeder.offer(list(10002, 100))).toBe(true);
    expect(updateLists).toHaveBeenCalledTimes(3);
  });

  it("only the account's lists of the fed kinds", () => {
    const { feeder, updateLists } = setup();
    expect(feeder.offer(list(10000, 100, other))).toBe(false);
    expect(feeder.offer(list(1, 100))).toBe(false);
    expect(feeder.offer(list(30000, 100))).toBe(false);
    expect(feeder.offer(undefined)).toBe(false);
    expect(feeder.offer({ kind: 3 })).toBe(false);
    expect(updateLists).not.toHaveBeenCalled();
  });

  it("signed out: nothing is given", () => {
    const updateLists = vi.fn();
    const feeder = new ListFeeder(
      { updateLists },
      { account: () => null, auto: () => true },
    );
    expect(feeder.offer(list(3, 1))).toBe(false);
    expect(updateLists).not.toHaveBeenCalled();
  });

  it("auto sync off: loaded and changed lists are not given; Sync now still is", async () => {
    const { feeder, updateLists, setAuto } = setup({ auto: false });
    const mute = list(10000, 100);
    expect(feeder.offer(mute)).toBe(false);
    expect(updateLists).not.toHaveBeenCalled();
    await feeder.sync([mute]);
    expect(sentIds(updateLists)).toEqual([[mute.id]]);
    // Turned on again: a list already given is not given twice.
    setAuto(true);
    expect(feeder.offer(mute)).toBe(false);
    expect(feeder.offer(list(10000, 200))).toBe(true);
  });

  it("Sync now gives the newest per kind in one call, also when given before", async () => {
    const { feeder, updateLists } = setup();
    const follows = list(3, 200);
    feeder.offer(follows);
    const mute1 = list(10000, 100);
    const mute2 = list(10000, 150);
    await feeder.sync([mute1, list(3, 100), mute2, follows, list(1, 999)]);
    expect(sentIds(updateLists)).toEqual([
      [follows.id],
      [mute2.id, follows.id],
    ]);
    expect(await feeder.sync([list(1, 1)])).toBeUndefined();
  });

  it("a refused (forged) list is swallowed", async () => {
    const updateLists = vi.fn(async () => {
      throw new TypeError("bad signature");
    });
    const feeder = new ListFeeder(
      { updateLists },
      { account: () => pk, auto: () => true },
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(feeder.offer({ ...list(3, 1), sig: "00".repeat(64) })).toBe(true);
    expect(await feeder.sync([list(10000, 1)])).toBeUndefined();
    warn.mockRestore();
  });
});

describe("auto sync setting", () => {
  class Mem {
    map = new Map<string, string>();
    getItem = (k: string) => this.map.get(k) ?? null;
    setItem = (k: string, v: string) => void this.map.set(k, v);
  }

  it("on by default, off once turned off, on again", () => {
    const m = new Mem();
    expect(readAutoSync(m)).toBe(true);
    writeAutoSync(m, false);
    expect(m.map.get(AUTO_SYNC_KEY)).toBe("off");
    expect(readAutoSync(m)).toBe(false);
    writeAutoSync(m, true);
    expect(readAutoSync(m)).toBe(true);
    expect(readAutoSync(undefined)).toBe(true);
  });
});

describe("on the fake gateway", () => {
  const tab = () =>
    createTestPush({
      configuredGateway: null,
      signer: fakeSigner({ secretKey: sk }),
      options: {
        verifier: verifyEvent,
        listen: { serviceWorkerMessages: false, coldTap: false },
      },
    });

  const on = async () => {
    const t = tab();
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.setGateway(t.gateway.origin)).ok).toBe(true);
    expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
    return t;
  };

  it("the mute list reaches the gateway; the follow list only with a 'follows' category", async () => {
    const t = await on();
    const feeder = new ListFeeder(t.push, {
      account: () => t.signer.pubkey,
      auto: () => true,
    });
    expect(t.push.state.lists?.missing).toEqual([10000]);
    const b = getPublicKey(other);
    const mute = list(10000, 100, sk, [["p", b]]);
    const follows = list(3, 100, sk, [["p", b]]);
    feeder.offer(mute);
    feeder.offer(follows);
    await vi.waitFor(() =>
      expect(t.gateway.lists(t.push.state.applied!.id).map((e) => e.id)).toEqual([
        mute.id,
      ]),
    );
    expect(t.push.state.lists?.missing).toEqual([]);
    expect(t.push.state.lists?.last).toMatchObject({ outcome: "ok", sent: [10000] });
    // "People I follow" for mentions: the kept follow list is sent with the edit.
    expect((await t.push.setFrom({ mention: "follows" })).ok).toBe(true);
    await vi.waitFor(() =>
      expect(t.gateway.lists(t.push.state.applied!.id).map((e) => e.kind)).toEqual([
        3, 10000,
      ]),
    );
    expect(t.push.state.lists?.missing).toEqual([]);
    t.push.dispose();
  });
});
