/**
 * The settings page's sender filter (`./senderFilter`): only the values the gateway offers,
 * what each category shows, the map `setFrom` gets; then the page's calls on the kit's fake
 * gateway: a choice while off goes out with `enable`, a change while on is sent, a value the
 * gateway does not offer is refused with words for it; a "none" left by the earlier build
 * (gateway or stored state) reads as the category off and is never sent again.
 */
import { createFakeGateway, createTestPush } from "@nostr-push/sdk/testing";
import { verifyEvent } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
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
    expect(offeredFrom({ fromValues: ["follows", "all"] })).toEqual([
      "all",
      "follows",
    ]);
    expect(offeredFrom({ fromValues: ["all"] })).toEqual(["all"]);
    expect(offeredFrom({ fromValues: [] })).toEqual([]);
    expect(offeredFrom(null)).toEqual([]);
  });

  it("shows a choice only when there is more than 'all'", () => {
    expect(fromChoice(["all", "follows"])).toBe(true);
    expect(fromChoice(["all"])).toBe(false);
    expect(fromChoice(["follows"])).toBe(false);
    expect(fromChoice([])).toBe(false);
  });

  it("a category shows the choice, else the gateway's, else 'all'", () => {
    expect(fromOf("mention", { from: { mention: "follows" } }, null)).toBe(
      "follows",
    );
    expect(fromOf("reply", { from: { mention: "follows" } }, null)).toBe("all");
    expect(fromOf("reply", {}, { from: { reply: "follows" } })).toBe("all");
    expect(fromOf("reply", null, { from: { reply: "follows" } })).toBe(
      "follows",
    );
    expect(fromOf("reply", null, null)).toBe("all");
  });

  it("setFrom gets every category's choice; 'all' is left out", () => {
    expect(fromWith(undefined, "mention", "follows")).toEqual({
      mention: "follows",
    });
    expect(fromWith({ mention: "follows" }, "reply", "follows")).toEqual({
      mention: "follows",
      reply: "follows",
    });
    expect(
      fromWith({ mention: "follows", reply: "follows" }, "mention", "all"),
    ).toEqual({ reply: "follows" });
    const cur = { mention: "follows" as const };
    fromWith(cur, "mention", "all");
    expect(cur).toEqual({ mention: "follows" });
  });

  it("has words for the values offered, and none for 'nobody'", () => {
    for (const locale of [en, ja]) {
      expect(Object.keys(locale.push.from).sort()).toEqual([
        "all",
        "follows",
        "followsNote",
        "label",
      ]);
    }
  });

  it("knows when the follow list is used", () => {
    expect(usesFollows({ from: {} })).toBe(false);
    expect(usesFollows({ from: { reply: "follows" } })).toBe(true);
    expect(usesFollows({})).toBe(false);
    expect(usesFollows(null)).toBe(false);
  });
});

describe("on the fake gateway", () => {
  const tab = (fromValues = ["all", "follows"]) => {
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
    expect(offeredFrom(t.push.state.gateway)).toEqual(["all", "follows"]);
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
    let next = fromWith(t.push.state.desired?.from, "reply", "follows");
    expect((await t.push.setFrom(next)).ok).toBe(true);
    expect(t.gateway.subs.get(id)!.settings.preferences.from).toMatchObject({
      reply: "follows",
    });
    expect(t.push.state.applied?.from).toEqual({ reply: "follows" });
    next = fromWith(t.push.state.desired?.from, "reply", "all");
    expect((await t.push.setFrom(next)).ok).toBe(true);
    expect(t.push.state.applied?.from ?? {}).toEqual({});
    t.push.dispose();
  });

  it("a gateway without 'follows': not offered, and refused with words", async () => {
    const t = await loaded(["all"]);
    expect(offeredFrom(t.push.state.gateway)).toEqual(["all"]);
    expect((await t.push.enable({ categories: ["mention"] })).ok).toBe(true);
    const out = await t.push.setFrom({ mention: "follows" });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.detail).toBe("notOffered");
      expect(outcomeText(out)).toEqual({ key: "push.error.notOffered" });
    }
    t.push.dispose();
  });
});

/**
 * A "none" from the earlier lumilumi (SDK db73f9c offered it as "nobody"): held by the
 * gateway, or stored in this device's manager state. Both read as the category off, so the
 * page shows its box unchecked and no sender menu, and no edit sends "none" again.
 */
describe("a 'none' from the earlier lumilumi", () => {
  /** The manager's state key in its store (the SDK's `STATE_KEY`, not exported). */
  const STATE_KEY = "manager\nstate";
  const ONE = /^\/v1\/subscriptions\/[^/]+$/;
  const CREATE = /^\/v1\/subscriptions$/;

  const on = async (fromValues = ["all", "follows", "none"]) => {
    const gateway = createFakeGateway();
    // The gateway still runs the earlier release: it advertises "none".
    gateway.meta.preferences.from = fromValues as never;
    const t = createTestPush({
      configuredGateway: null,
      gateway,
      options: {
        verifier: verifyEvent,
        listen: { serviceWorkerMessages: false, coldTap: false },
      },
    });
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    expect((await t.push.setGateway(t.gateway.origin)).ok).toBe(true);
    expect((await t.push.enable({ categories: ["mention", "reply"] })).ok).toBe(
      true,
    );
    return t;
  };

  const sent = (t: Awaited<ReturnType<typeof on>>) =>
    JSON.stringify([
      ...t.gateway.bodies("PATCH", ONE),
      ...t.gateway.bodies("POST", CREATE),
    ]);

  it("a gateway that still advertises 'none': only 'all' and 'follows' are offered", async () => {
    const t = await on();
    expect(t.push.state.gateway?.fromValues).not.toContain("none");
    expect(offeredFrom(t.push.state.gateway)).toEqual(["all", "follows"]);
    expect(fromChoice(offeredFrom(t.push.state.gateway))).toBe(true);
    t.push.dispose();
  });

  it("held by the gateway: the category reads as off, and an edit never sends 'none'", async () => {
    const t = await on();
    const sub = t.gateway.subs.get(t.push.state.applied!.id)!;
    sub.settings.preferences.from = { reply: "none" } as never;
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.applied?.categories).toEqual(["mention"]);
    expect(t.push.state.applied?.from).toBeUndefined();
    expect(fromOf("reply", t.push.state.desired, t.push.state.applied)).toBe(
      "all",
    );
    const next = fromWith(t.push.state.desired?.from, "mention", "follows");
    expect((await t.push.setFrom(next)).ok).toBe(true);
    const prefs = t.gateway.subs.get(t.push.state.applied!.id)!.settings
      .preferences;
    expect(prefs).toMatchObject({
      categories: ["mention"],
      from: { mention: "follows" },
    });
    expect(sent(t)).not.toContain("none");
    // Checking the box again turns the category on ("all").
    expect((await t.push.setCategories(["mention", "reply"])).ok).toBe(true);
    expect(t.push.state.applied?.categories).toEqual(["mention", "reply"]);
    expect(fromOf("reply", t.push.state.desired, t.push.state.applied)).toBe(
      "all",
    );
    expect(sent(t)).not.toContain("none");
    t.push.dispose();
  });

  it("held by the gateway, the box checked first: the category turns on, no 'none' sent", async () => {
    const t = await on();
    const sub = t.gateway.subs.get(t.push.state.applied!.id)!;
    sub.settings.preferences.from = { reply: "none" } as never;
    expect((await t.push.refresh()).ok).toBe(true);
    expect(t.push.state.applied?.categories).toEqual(["mention"]);
    expect((await t.push.setCategories(["mention", "reply"])).ok).toBe(true);
    expect(t.push.state.applied?.categories).toEqual(["mention", "reply"]);
    expect(
      t.gateway.subs.get(t.push.state.applied!.id)!.settings.preferences
        .categories,
    ).toEqual(["mention", "reply"]);
    expect(sent(t)).not.toContain("none");
    t.push.dispose();
  });

  it("stored on this device: the next page reads the category as off, and sends it so", async () => {
    const t = await on();
    const stored = (await t.store.getValue(STATE_KEY)) as {
      accounts: Record<string, Record<string, unknown>>;
    };
    const account = stored.accounts[t.signer.pubkey];
    expect(account).toBeDefined();
    // The earlier lumilumi stored "nobody" for replies and had not sent it yet.
    account.desired = {
      categories: ["mention", "reply"],
      dm: false,
      from: { reply: "none", mention: "follows" },
    };
    account.pending = { kind: "edit", fields: ["from"] };
    account.attention = "pending";
    await t.store.setValue(STATE_KEY, stored);
    t.push.dispose();

    const t2 = createTestPush({
      configuredGateway: null,
      gateway: t.gateway,
      store: t.store,
      pushManager: t.pushManager,
      signer: t.signer,
      options: {
        verifier: verifyEvent,
        listen: { serviceWorkerMessages: false, coldTap: false },
      },
    });
    await t2.push.start();
    await t2.push.setAccount(t2.signer.pubkey);
    expect(t2.push.state.desired).toMatchObject({
      categories: ["mention"],
      from: { mention: "follows" },
    });
    expect(fromOf("reply", t2.push.state.desired, t2.push.state.applied)).toBe(
      "all",
    );
    expect((await t2.push.repair()).ok).toBe(true);
    const prefs = t2.gateway.subs.get(t2.push.state.applied!.id)!.settings
      .preferences;
    expect(prefs).toMatchObject({
      categories: ["mention"],
      from: { mention: "follows" },
    });
    expect(t2.push.state.attention).toBeNull();
    expect(sent(t2 as never)).not.toContain("none");
    t2.push.dispose();
  });
});
