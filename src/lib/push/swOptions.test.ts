import { installNostrPush } from "@nostr-push/sw";
import { MemoryRecordStore } from "@nostr-push/sdk";
import { describe, expect, it } from "vitest";
import { pushClickUrl } from "./swOptions";

const ORIGIN = "https://app.example.com";

/** A Service Worker scope with no open window: every tap is a cold tap. */
const fakeScope = () => {
  const handlers = new Map<string, (e: unknown) => void>();
  const opened: string[] = [];
  const scope = {
    addEventListener: (type: string, fn: (e: never) => void) =>
      handlers.set(type, fn as (e: unknown) => void),
    registration: { showNotification: async () => {} },
    clients: {
      matchAll: async () => [],
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
    location: { origin: ORIGIN },
  };
  installNostrPush(scope, {
    store: new MemoryRecordStore(),
    clickUrl: pushClickUrl(ORIGIN),
  });
  const click = async (routing: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    handlers.get("notificationclick")!({
      notification: { data: { nostrPush: routing }, close: () => {} },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    await Promise.all(waits);
  };
  return { opened, click };
};

describe("Service Worker click URL", () => {
  it("a stored event tap opens the tap fragment", async () => {
    const sw = fakeScope();
    await sw.click({
      gateway: "https://gw.example.com",
      sub: "s",
      to: "a".repeat(64),
      type: "event",
      id: "b".repeat(64),
      category: "reply",
      tap: "T".repeat(22),
    });
    expect(sw.opened).toEqual([`${ORIGIN}/#nostr-push-tap=${"T".repeat(22)}`]);
  });

  it("control notifications without a tap id open the notifications page", async () => {
    const sw = fakeScope();
    for (const type of ["test", "wake", "activation", "expiring", "generic"]) {
      await sw.click({ gateway: null, sub: "s", to: "a".repeat(64), type });
    }
    expect(sw.opened).toEqual(
      Array.from({ length: 5 }, () => `${ORIGIN}/notifications`),
    );
  });
});
