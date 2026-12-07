import { MemoryRecordStore, type NostrEvent } from "@nostr-push/sdk";
import { tapKey } from "@nostr-push/sw/store";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
} from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  configuredReadRelays,
  handleColdTap,
  handleWarmTap,
  NOTIFICATIONS_PATH,
  notePath,
  routeTap,
  type TapDeps,
  type TapRouting,
  tapTargetId,
} from "./tap";

const RELAY = "wss://relay.example.com/";
const OTHER_RELAY = "wss://evil.example.org/";

const userSk = generateSecretKey();
const user = getPublicKey(userSk);
const authorSk = generateSecretKey();
const noteId = "a".repeat(64);

const sign = (kind: number, tags: string[][], content = "hi"): NostrEvent =>
  finalizeEvent({ kind, tags, content, created_at: 1_800_000_000 }, authorSk);

const routingFor = (
  event: NostrEvent,
  category: string,
  extra: Partial<TapRouting> = {},
): TapRouting => ({
  gateway: "https://gw.example.com",
  api: "https://gw.example.com/api",
  sub: "sub1",
  to: user,
  type: "event",
  id: event.id,
  kind: event.kind,
  category,
  relay: OTHER_RELAY,
  ...extra,
});

interface Spy extends TapDeps {
  paths: string[];
  toasts: string[];
  fetched: string[][];
}

const deps = (
  events: NostrEvent[],
  opts: { relays?: string[]; from?: string; pubkey?: string } = {},
): Spy => {
  const d: Spy = {
    paths: [],
    toasts: [],
    fetched: [],
    currentPubkey: () => opts.pubkey ?? user,
    readRelays: async () => opts.relays ?? [RELAY],
    fetchEvent: async (id, relays) => {
      d.fetched.push(relays);
      const event = events.find((e) => e.id === id);
      return event ? { event, from: opts.from ?? RELAY } : undefined;
    },
    goto: (path) => {
      d.paths.push(path);
    },
    toast: (kind) => {
      d.toasts.push(kind);
    },
  };
  return d;
};

describe("routeTap", () => {
  it("opens a verified reply", async () => {
    const reply = sign(1, [
      ["e", noteId],
      ["p", user],
    ]);
    const d = deps([reply]);
    expect(await routeTap(routingFor(reply, "reply"), d)).toBe(
      notePath(reply.id),
    );
    expect(d.paths).toEqual([notePath(reply.id)]);
    expect(d.toasts).toEqual([]);
    // fetched from the approved read relays, never from the payload hint
    expect(d.fetched).toEqual([[RELAY]]);
  });

  it("opens the reacted note for a reaction, repost and zap", async () => {
    const reaction = sign(
      7,
      [
        ["e", "b".repeat(64)],
        ["e", noteId],
        ["p", user],
      ],
      "+",
    );
    const repost = sign(6, [
      ["e", noteId, RELAY],
      ["p", user],
    ]);
    const zap = sign(9735, [
      ["p", user],
      ["e", noteId],
    ]);
    for (const [ev, cat] of [
      [reaction, "reaction"],
      [repost, "repost"],
      [zap, "zap"],
    ] as const) {
      const d = deps([ev]);
      expect(await routeTap(routingFor(ev, cat), d)).toBe(notePath(noteId));
    }
  });

  it("nevent carries no relay hint", () => {
    const decoded = nip19.decode(notePath(noteId).slice(1));
    expect(decoded).toEqual({
      type: "nevent",
      data: { id: noteId, relays: [] },
    });
  });

  it("a zap without a note target goes to notifications", async () => {
    const zap = sign(9735, [["p", user]]);
    const d = deps([zap]);
    expect(await routeTap(routingFor(zap, "zap"), d)).toBe(NOTIFICATIONS_PATH);
    expect(d.toasts).toEqual([]);
  });

  it("dm, test and control notifications go to notifications without fetching", async () => {
    const d = deps([]);
    const base = { gateway: null, sub: "s", to: user } as const;
    for (const r of [
      { ...base, type: "event", id: noteId, kind: 1059, category: "dm" },
      { ...base, type: "test" },
      { ...base, type: "wake" },
      { ...base, type: "generic" },
      { ...base, type: "event" },
    ] as TapRouting[]) {
      expect(await routeTap(r, d)).toBe(NOTIFICATIONS_PATH);
    }
    expect(d.fetched).toEqual([]);
    expect(d.toasts).toEqual([]);
  });

  it("another account: toast and notifications", async () => {
    const reply = sign(1, [["p", user]]);
    const d = deps([reply], { pubkey: "c".repeat(64) });
    expect(await routeTap(routingFor(reply, "reply"), d)).toBe(
      NOTIFICATIONS_PATH,
    );
    expect(d.toasts).toEqual(["other-account"]);
    expect(d.fetched).toEqual([]);
  });

  it("no read relays (timeout): notifications", async () => {
    const reply = sign(1, [["p", user]]);
    const d = deps([reply], { relays: [] });
    expect(await routeTap(routingFor(reply, "reply"), d)).toBe(
      NOTIFICATIONS_PATH,
    );
    expect(d.toasts).toEqual(["failed"]);
  });

  it("event not found or fetch error: notifications", async () => {
    const reply = sign(1, [["p", user]]);
    const d = deps([]);
    expect(await routeTap(routingFor(reply, "reply"), d)).toBe(
      NOTIFICATIONS_PATH,
    );
    const e = deps([reply]);
    e.fetchEvent = async () => {
      throw new Error("closed");
    };
    expect(await routeTap(routingFor(reply, "reply"), e)).toBe(
      NOTIFICATIONS_PATH,
    );
    expect([...d.toasts, ...e.toasts]).toEqual(["failed", "failed"]);
  });

  describe("verification failures end on notifications", () => {
    const reply = sign(1, [["p", user]]);
    const cases: [string, NostrEvent, TapRouting, { from?: string }][] = [
      [
        "unapproved relay",
        reply,
        routingFor(reply, "reply"),
        { from: OTHER_RELAY },
      ],
      [
        "bad signature",
        { ...reply, content: "tampered" },
        routingFor(reply, "reply"),
        {},
      ],
      [
        "no p tag for the user",
        sign(1, [["p", "d".repeat(64)]]),
        routingFor(sign(1, [["p", "d".repeat(64)]]), "reply"),
        {},
      ],
      ["kind differs", reply, routingFor(reply, "reply", { kind: 7 }), {}],
      ["kind outside the category", reply, routingFor(reply, "reaction"), {}],
    ];
    for (const [name, event, routing, opts] of cases) {
      it(name, async () => {
        const d = deps([event], opts);
        expect(await routeTap(routing, d)).toBe(NOTIFICATIONS_PATH);
        expect(d.toasts).toEqual(["failed"]);
      });
    }
  });
});

describe("tapTargetId", () => {
  it("ignores malformed e tags", () => {
    const ev = sign(7, [
      ["e", noteId],
      ["e", "not-hex"],
      ["p", user],
    ]);
    expect(tapTargetId(ev, "reaction")).toBe(noteId);
    expect(tapTargetId(ev, "unknown")).toBeUndefined();
  });
});

describe("cold and warm taps", () => {
  let store: MemoryRecordStore;
  const tapId = "T".repeat(22);
  const now = Math.floor(Date.now() / 1000);

  beforeEach(() => {
    store = new MemoryRecordStore();
  });

  it("removes the fragment first, takes the stored tap and routes it", async () => {
    const reply = sign(1, [["p", user]]);
    await store.setValue(tapKey(tapId), {
      ...routingFor(reply, "reply", { tap: tapId }),
      shownAt: now,
    });
    const order: string[] = [];
    const d = deps([reply]);
    const goto = d.goto;
    d.goto = (p) => {
      order.push("goto");
      return goto(p);
    };
    const strip = vi.fn(() => {
      order.push("strip");
    });
    const r = await handleColdTap(`#nostr-push-tap=${tapId}`, store, strip, d);
    expect(r).toBe(notePath(reply.id));
    expect(order).toEqual(["strip", "goto"]);
    expect(await store.getValue(tapKey(tapId))).toBeUndefined();
  });

  it("no relays: fragment removed, ends on notifications", async () => {
    const reply = sign(1, [["p", user]]);
    await store.setValue(tapKey(tapId), {
      ...routingFor(reply, "reply"),
      shownAt: now,
    });
    const strip = vi.fn();
    const d = deps([reply], { relays: [] });
    expect(
      await handleColdTap(`#nostr-push-tap=${tapId}`, store, strip, d),
    ).toBe(NOTIFICATIONS_PATH);
    expect(strip).toHaveBeenCalledOnce();
    expect(d.paths).toEqual([NOTIFICATIONS_PATH]);
  });

  it("unknown or expired tap id: notifications", async () => {
    const strip = vi.fn();
    const d = deps([]);
    expect(
      await handleColdTap(`#nostr-push-tap=${tapId}`, store, strip, d),
    ).toBe(NOTIFICATIONS_PATH);
    await store.setValue(tapKey(tapId), {
      ...routingFor(sign(1, [["p", user]]), "reply"),
      shownAt: now - 8 * 86400,
    });
    expect(
      await handleColdTap(`#nostr-push-tap=${tapId}`, store, strip, d),
    ).toBe(NOTIFICATIONS_PATH);
    expect(strip).toHaveBeenCalledTimes(2);
  });

  it("no tap id in the fragment: nothing happens", async () => {
    const strip = vi.fn();
    const d = deps([]);
    expect(await handleColdTap("#cache", store, strip, d)).toBe(false);
    expect(await handleColdTap("", store, strip, d)).toBe(false);
    expect(strip).not.toHaveBeenCalled();
    expect(d.paths).toEqual([]);
  });

  it("warm tap drops the stored copy and routes the message routing", async () => {
    const reply = sign(1, [["p", user]]);
    const routing = routingFor(reply, "mention", { tap: tapId });
    await store.setValue(tapKey(tapId), { ...routing, shownAt: now });
    const d = deps([reply]);
    expect(await handleWarmTap(routing, store, d)).toBe(notePath(reply.id));
    expect(await store.getValue(tapKey(tapId))).toBeUndefined();
  });
});

describe("tap relays: the account's configured read relays only", () => {
  const ROUTE_RELAY = "wss://route-hint.example.net/";

  it("custom relay set: read relays of the setting", () => {
    expect(
      configuredReadRelays({
        useRelaySet: "1",
        relays: [
          { url: RELAY, read: true },
          { url: "wss://write-only.example.com/", read: false },
        ],
      }),
    ).toEqual([RELAY]);
  });

  it("kind:10002: unmarked and read relays, never write-only", () => {
    const ev = {
      kind: 10002,
      tags: [
        ["r", RELAY],
        ["r", "wss://read.example.com/", "read"],
        ["r", "wss://write.example.com/", "write"],
        ["p", "x"],
      ],
    };
    expect(configuredReadRelays({ useRelaySet: "0", relays: [] }, ev)).toEqual([
      RELAY,
      "wss://read.example.com/",
    ]);
    expect(configuredReadRelays({ useRelaySet: "0", relays: [] })).toEqual([]);
  });

  it("a route-derived relay outside the configured set is never asked nor accepted", async () => {
    // The page was opened from a nevent with a relay hint: the app's current default
    // relays include ROUTE_RELAY, the account's configuration does not.
    const approved = configuredReadRelays({
      useRelaySet: "1",
      relays: [{ url: RELAY, read: true }],
    });
    expect(approved).not.toContain(ROUTE_RELAY);
    const reply = sign(1, [["p", user]]);
    const d = deps([reply], { relays: approved, from: ROUTE_RELAY });
    expect(await routeTap(routingFor(reply, "reply"), d)).toBe(
      NOTIFICATIONS_PATH,
    );
    expect(d.fetched).toEqual([[RELAY]]);
    expect(d.toasts).toEqual(["failed"]);
  });
});
