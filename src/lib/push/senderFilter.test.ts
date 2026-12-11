/**
 * The settings page's sender filter (`./senderFilter`): only the values the gateway offers,
 * what each category shows, the map `setFrom` gets; then the page's calls on the kit's fake
 * gateway: a choice while off goes out with `enable`, a change while on is sent, a value the
 * gateway does not offer is refused with words for it.
 */
import { createFakeGateway, createTestPush } from "@nostr-push/sdk/testing";
import { verifyEvent } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import { outcomeText } from "./outcomeText";
import {
  fromChoice,
  fromOf,
  fromWith,
  offeredFrom,
  usesFollows,
} from "./senderFilter";

describe("sender filter choices", () => {
  it("offers only what the gateway lists, in lumilumi's order", () => {
    expect(offeredFrom({ fromValues: ["none", "all", "follows"] })).toEqual([
      "all",
      "follows",
      "none",
    ]);
    expect(offeredFrom({ fromValues: ["all", "follows", "mutuals"] })).toEqual([
      "all",
      "follows",
    ]);
    expect(offeredFrom({ fromValues: [] })).toEqual([]);
    expect(offeredFrom(null)).toEqual([]);
  });

  it("shows a choice only when there is more than 'all'", () => {
    expect(fromChoice(["all", "follows", "none"])).toBe(true);
    expect(fromChoice(["all"])).toBe(false);
    expect(fromChoice(["follows", "none"])).toBe(false);
    expect(fromChoice([])).toBe(false);
  });

  it("a category shows the choice, else the gateway's, else 'all'", () => {
    expect(fromOf("mention", { from: { mention: "follows" } }, null)).toBe(
      "follows",
    );
    expect(fromOf("reply", { from: { mention: "follows" } }, null)).toBe("all");
    expect(fromOf("reply", {}, { from: { reply: "none" } })).toBe("all");
    expect(fromOf("reply", null, { from: { reply: "none" } })).toBe("none");
    expect(fromOf("reply", null, null)).toBe("all");
  });

  it("setFrom gets every category's choice; 'all' is left out", () => {
    expect(fromWith(undefined, "mention", "follows")).toEqual({
      mention: "follows",
    });
    expect(fromWith({ mention: "follows" }, "reply", "none")).toEqual({
      mention: "follows",
      reply: "none",
    });
    expect(
      fromWith({ mention: "follows", reply: "none" }, "mention", "all"),
    ).toEqual({ reply: "none" });
    // A stored value the gateway does not offer is dropped (it would refuse the whole map).
    expect(
      fromWith({ mention: "none", reply: "none" }, "repost", "follows", [
        "all",
        "follows",
      ]),
    ).toEqual({ repost: "follows" });
    const cur = { mention: "follows" as const };
    fromWith(cur, "mention", "all");
    expect(cur).toEqual({ mention: "follows" });
  });

  it("knows when the follow list is used", () => {
    expect(usesFollows({ from: { reply: "none" } })).toBe(false);
    expect(usesFollows({ from: { reply: "follows" } })).toBe(true);
    expect(usesFollows({})).toBe(false);
    expect(usesFollows(null)).toBe(false);
  });
});

describe("on the fake gateway", () => {
  const tab = (fromValues = ["all", "follows", "none"]) => {
    const gateway = createFakeGateway();
    gateway.meta.preferences.from = fromValues as never;
    return createTestPush({
      configuredGateway: null,
      gateway,
      options: {
        verifier: verifyEvent,
        listen: { serviceWorkerMessages: false, coldTap: false },
      },
    });
  };

  const loaded = async (fromValues?: string[]) => {
    const t = tab(fromValues);
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.setGateway(t.gateway.origin)).ok).toBe(true);
    return t;
  };

  it("a choice made while off is sent by enable", async () => {
    const t = await loaded();
    expect(offeredFrom(t.push.state.gateway)).toEqual(["all", "follows", "none"]);
    const off = await t.push.setFrom(fromWith(undefined, "mention", "follows"));
    expect(off).toEqual({ ok: true, value: null });
    expect((await t.push.enable({ categories: ["mention", "reply"] })).ok).toBe(true);
    const sub = t.gateway.subs.get(t.push.state.applied!.id)!;
    expect(sub.settings.preferences.from).toMatchObject({ mention: "follows" });
    expect(fromOf("mention", t.push.state.desired, t.push.state.applied)).toBe(
      "follows",
    );
    expect(fromOf("reply", t.push.state.desired, t.push.state.applied)).toBe("all");
    // Kind 3 is needed now and not held.
    expect(t.push.state.lists?.missing).toContain(3);
    t.push.dispose();
  });

  it("a change while on is sent; back to 'all' clears it", async () => {
    const t = await loaded();
    expect((await t.push.enable({ categories: ["mention", "reply"] })).ok).toBe(true);
    const id = t.push.state.applied!.id;
    let next = fromWith(t.push.state.desired?.from, "reply", "none");
    expect((await t.push.setFrom(next)).ok).toBe(true);
    expect(t.gateway.subs.get(id)!.settings.preferences.from).toMatchObject({
      reply: "none",
    });
    expect(t.push.state.applied?.from).toEqual({ reply: "none" });
    next = fromWith(t.push.state.desired?.from, "reply", "all");
    expect((await t.push.setFrom(next)).ok).toBe(true);
    expect(t.push.state.applied?.from ?? {}).toEqual({});
    t.push.dispose();
  });

  it("a gateway without 'none': not offered, and refused with words", async () => {
    const t = await loaded(["all", "follows"]);
    expect(offeredFrom(t.push.state.gateway)).toEqual(["all", "follows"]);
    expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
    const out = await t.push.setFrom({ mention: "none" });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.detail).toBe("notOffered");
      expect(outcomeText(out)).toEqual({ key: "push.error.notOffered" });
    }
    t.push.dispose();
  });
});
