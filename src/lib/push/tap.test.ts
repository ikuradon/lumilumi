import {
  type NostrEvent,
  type NotificationRouting,
  tapKey,
} from "@nostr-push/sdk";
import type { NotificationClick } from "@nostr-push/sdk/manager/core";
import { createTestPush, fakeRelays, tamperedEvent } from "@nostr-push/sdk/testing";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
} from "nostr-tools";
import { verifyEvent } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";
import {
  accountReadRelays,
  clickRoute,
  configuredReadRelays,
  NOTIFICATIONS_PATH,
  notePath,
  shortNpub,
  waitReadRelays,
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
  extra: Partial<NotificationRouting> = {},
): NotificationRouting => ({
  gateway: "https://push.example.com",
  api: "https://push.example.com/api",
  sub: "sub1",
  to: user,
  type: "event",
  id: event.id,
  kind: event.kind,
  category,
  relay: OTHER_RELAY,
  ...extra,
});

/**
 * Runs one click through the real manager (relays and verifier as lumilumi passes them, the
 * kit's relays and fetcher) and returns the route lumilumi takes for it, and the relays the
 * fetcher connected to.
 */
const deliver = async (
  routing: NotificationRouting,
  o: {
    events?: Record<string, NostrEvent[]>;
    relays?: string[];
    account?: string;
    cold?: boolean;
  } = {},
) => {
  const tapId = "T".repeat(22);
  const cleared: string[] = [];
  const net = fakeRelays(o.events ?? {});
  const { push, store, clock } = createTestPush({
    relays: net,
    configuredGateway: null,
    location: { href: `https://lumilumi.example/#nostr-push-tap=${tapId}` },
    options: {
      // The verifier and a relay list as manager.ts passes them; short timeouts for the test.
      verifier: verifyEvent,
      relays: () => o.relays ?? [RELAY],
      fetcher: net.fetcher,
      listen: { serviceWorkerMessages: false, coldTap: false },
      tapTimeouts: { account: 50, relays: 200, fetch: 200 },
      clearTapFragment: (url) => {
        cleared.push(url.href);
      },
    },
  });
  await push.setAccount(o.account ?? user);
  await push.start();
  const click = new Promise<NotificationClick>((r) =>
    push.onNotificationClick(r),
  );
  if (o.cold) {
    await store.setValue(tapKey(tapId), {
      ...routing,
      tap: tapId,
      shownAt: Math.floor(clock.now() / 1000),
    });
    expect(await push.handleColdTap()).toBe(true);
  } else {
    expect(
      await push.handleMessage({
        type: "nostr-push:click",
        notification: routing,
      }),
    ).toBe(true);
  }
  const c = await click;
  push.dispose();
  return { route: clickRoute(c), click: c, asked: net.opened, cleared };
};

describe("taps through the manager", () => {
  it("opens a verified reply", async () => {
    const reply = sign(1, [["p", user]]);
    const { route, asked } = await deliver(routingFor(reply, "reply"), {
      events: { [RELAY]: [reply] },
    });
    expect(route).toEqual({ path: notePath(reply.id) });
    expect(asked).toEqual([RELAY]);
  });

  it("opens the reacted note for a reaction", async () => {
    const reaction = sign(7, [
      ["e", "b".repeat(64)],
      ["e", noteId],
      ["p", user],
    ]);
    const { route } = await deliver(routingFor(reaction, "reaction"), {
      events: { [RELAY]: [reaction] },
    });
    expect(route).toEqual({ path: notePath(noteId) });
  });

  it("a cold tap clears the fragment and routes the stored tap", async () => {
    const reply = sign(1, [["p", user]]);
    const { route, cleared } = await deliver(routingFor(reply, "mention"), {
      events: { [RELAY]: [reply] },
      cold: true,
    });
    expect(cleared).toEqual(["https://lumilumi.example/"]);
    expect(route).toEqual({ path: notePath(reply.id) });
  });

  it("never asks nor accepts the payload's relay hint", async () => {
    const reply = sign(1, [["p", user]]);
    const { route, asked } = await deliver(routingFor(reply, "reply"), {
      events: { [OTHER_RELAY]: [reply] },
    });
    expect(asked).not.toContain(OTHER_RELAY);
    expect(route).toEqual({ path: NOTIFICATIONS_PATH, toast: "failed" });
  });

  it("a tampered event is not opened", async () => {
    const reply = sign(1, [["p", user]]);
    const forged = tamperedEvent(reply);
    const { route } = await deliver(routingFor(reply, "reply"), {
      events: { [RELAY]: [forged] },
    });
    expect(route).toEqual({ path: NOTIFICATIONS_PATH, toast: "failed" });
  });

  it("another account: toast and notifications", async () => {
    const reply = sign(1, [["p", user]]);
    const { route, asked } = await deliver(routingFor(reply, "reply"), {
      events: { [RELAY]: [reply] },
      account: getPublicKey(generateSecretKey()),
    });
    expect(route).toEqual({ path: NOTIFICATIONS_PATH, toast: "other-account" });
    expect(asked).toEqual([]);
  });

  it("no read relays: notifications with the failure toast", async () => {
    const reply = sign(1, [["p", user]]);
    const { route, click } = await deliver(routingFor(reply, "reply"), {
      events: { [RELAY]: [reply] },
      relays: [],
    });
    expect(click.failure).toBe("noRelays");
    expect(route).toEqual({ path: NOTIFICATIONS_PATH, toast: "failed" });
  });

  it("dm and test notifications go to notifications without fetching", async () => {
    const reply = sign(1, [["p", user]]);
    for (const routing of [
      routingFor(reply, "dm"),
      { ...routingFor(reply, "reply"), type: "test" as const },
    ]) {
      const { route, asked } = await deliver(routing, {
        events: { [RELAY]: [reply] },
      });
      expect(route).toEqual({ path: NOTIFICATIONS_PATH });
      expect(asked).toEqual([]);
    }
  });
});

describe("clickRoute", () => {
  const base: NotificationClick = {
    source: "warm",
    account: user,
    forActiveAccount: true,
    type: "event",
  };
  const event = sign(1, [["p", user]]);

  it("a verified target of an account that is no longer active is not opened", () => {
    expect(
      clickRoute({
        ...base,
        forActiveAccount: false,
        verified: { event, relay: RELAY },
        target: { id: event.id, relation: "self" },
      }),
    ).toEqual({ path: NOTIFICATIONS_PATH, toast: "other-account" });
  });

  it("verified without a target (e.g. a zap without a note): notifications", () => {
    expect(clickRoute({ ...base, verified: { event, relay: RELAY } })).toEqual({
      path: NOTIFICATIONS_PATH,
    });
  });

  it("expired or missing tap record: notifications without a toast", () => {
    expect(clickRoute({ ...base, failure: "expired" })).toEqual({
      path: NOTIFICATIONS_PATH,
    });
    expect(clickRoute({ ...base, failure: "noRecord" })).toEqual({
      path: NOTIFICATIONS_PATH,
    });
  });

  it("nevent carries no relay hint", () => {
    const decoded = nip19.decode(notePath(noteId).slice(1));
    expect(decoded.type).toBe("nevent");
    expect(decoded.data).toMatchObject({ id: noteId, relays: [] });
  });
});

describe("tap relays: the account's configured read relays only", () => {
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

  it("only the active settings' account gets relays; another account none", () => {
    const setting = {
      pubkey: user,
      useRelaySet: "1",
      relays: [{ url: RELAY, read: true }],
    };
    const none = () => undefined;
    expect(accountReadRelays(setting, user, none)).toEqual([RELAY]);
    expect(accountReadRelays(setting, "b".repeat(64), none)).toEqual([]);
    expect(accountReadRelays({ ...setting, pubkey: "" }, user, none)).toEqual([]);
    const asked: string[] = [];
    const k10002 = (pk: string) => {
      asked.push(pk);
      return { kind: 10002, tags: [["r", OTHER_RELAY]] };
    };
    expect(
      accountReadRelays({ ...setting, useRelaySet: "0" }, user, k10002),
    ).toEqual([OTHER_RELAY]);
    expect(asked).toEqual([user]);
  });

  it("short npub for buttons", () => {
    const npub = nip19.npubEncode(user);
    expect(shortNpub(user)).toBe(`${npub.slice(0, 9)}…${npub.slice(-4)}`);
  });

  it("waits for the relays to load, until the manager stops waiting", async () => {
    vi.useFakeTimers();
    try {
      let relays: string[] = [];
      const waiting = waitReadRelays(() => relays, new AbortController().signal, 100);
      await vi.advanceTimersByTimeAsync(300);
      relays = [RELAY];
      await vi.advanceTimersByTimeAsync(100);
      expect(await waiting).toEqual([RELAY]);
      const stop = new AbortController();
      const empty = waitReadRelays(() => [], stop.signal, 100);
      await vi.advanceTimersByTimeAsync(1000);
      stop.abort();
      await vi.advanceTimersByTimeAsync(100);
      expect(await empty).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
