/**
 * What the settings page (`/settings/push`) reads from the manager's state, on the kit's
 * fakes with lumilumi's options: the signer wait before "Turn on", the device gateway that
 * could not be loaded (and "Try again" with its origin), a URL that is not a gateway, and a
 * tap for another account.
 */
import type { NotificationClick } from "@nostr-push/sdk/manager/core";
import { trackNostrLogin } from "@nostr-push/sdk/nostr-login";
import {
  createFakeGateway,
  createTestPush,
  fakeRelays,
  type TestPushOverrides,
} from "@nostr-push/sdk/testing";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { verifyEvent } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";
import { outcomeText } from "./outcomeText";

const tab = (over: TestPushOverrides = {}) =>
  createTestPush({
    configuredGateway: null,
    ...over,
    options: {
      verifier: verifyEvent,
      listen: { serviceWorkerMessages: false, coldTap: false },
      ...over.options,
    },
  });

const METADATA = "/.well-known/nostr-push.json";

/**
 * Turned on at the fake gateway in an earlier tab, then the page loads again (the gateway's
 * `down` makes it unreachable for the new tab).
 */
const onThenReload = async () => {
  const first = tab();
  await first.push.start();
  await first.push.setAccount(first.signer.pubkey);
  expect((await first.push.setGateway(first.gateway.origin)).ok).toBe(true);
  expect((await first.push.enable({ categories: ["reply"] })).ok).toBe(true);
  first.push.dispose();
  return tab({
    gateway: first.gateway,
    signer: first.signer,
    store: first.store,
    pushManager: first.pushManager,
  });
};

describe("Turn on waits for the signer", () => {
  it("signer is pending until nostr-login's init finished", async () => {
    const nlAuth = new EventTarget();
    const presence = trackNostrLogin({
      readyTimeoutMs: 10_000,
      window: { document: nlAuth },
    });
    const t = tab({ options: { presence } });
    await t.push.setAccount(t.signer.pubkey);
    void t.push.start();
    expect(t.push.state.signer).toBe("pending");
    presence.ready();
    await vi.waitFor(() => expect(t.push.state.signer).not.toBe("pending"));
    t.push.dispose();
  });
});

describe("the device gateway", () => {
  it("loading, then unreachable: on without a gateway; Try again reloads the device gateway", async () => {
    const t = await onThenReload();
    const load = t.gateway.hold({ path: METADATA });
    const started = t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    // The page shows "loading the gateway".
    await load.reached;
    expect(t.push.state.busy).toBe("loadGateway");
    // The held load fails, and so does every request after it (the upkeep's retry).
    t.gateway.failNext("network", { path: METADATA });
    t.gateway.down = true;
    load.release();
    await started;
    // The page shows "could not be reached" and "Try again" with the device gateway's origin
    // (the user does not type it again).
    expect(t.push.state).toMatchObject({
      status: "on",
      gateway: null,
      deviceGateway: t.gateway.origin,
      busy: null,
    });
    expect(t.push.state.lastOutcome).toMatchObject({ op: "loadGateway" });
    t.gateway.down = false;
    // Try again (an on account is not asked again).
    const origin = t.push.state.deviceGateway;
    expect(origin && (await t.push.setGateway(origin)).ok).toBe(true);
    expect(t.push.state.gateway?.origin).toBe(t.gateway.origin);
    expect(t.push.state.lastOutcome).toBeNull();
    // Turned off: no device gateway any more, so the URL field opens again.
    expect((await t.push.disable()).ok).toBe(true);
    expect(t.push.state.deviceGateway).toBeNull();
    t.push.dispose();
  });

  it("another gateway is refused while this one has registrations", async () => {
    const t = await onThenReload();
    t.gateway.down = true;
    const other = createFakeGateway({ origin: "https://other.example.com" });
    t.gateway.elsewhere = other.fetch;
    await t.push.setAccount(t.signer.pubkey);
    await t.push.start();
    expect(t.push.state.gateway).toBeNull();
    t.gateway.down = false;
    const out = await t.push.setGateway(other.origin, {
      verifyAccount: false,
    });
    expect(out).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "gatewayInUse",
    });
    expect(t.push.state.gateway).toBeNull();
    t.push.dispose();
  });
});

describe("Load with a URL that is not a gateway", () => {
  it.each([
    ["a 404", () => new Response("not found", { status: 404 })],
    [
      "a web page",
      () =>
        new Response("<!doctype html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ],
  ])("%s says so (not a repair)", async (_name, answer) => {
    const t = tab();
    t.gateway.elsewhere = async () => answer();
    await t.push.setAccount(t.signer.pubkey);
    await t.push.start();
    const out = await t.push.setGateway("https://www.example.org/", {
      verifyAccount: true,
    });
    expect(out).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "notAGateway",
      action: "none",
    });
    expect(out.ok || outcomeText(out).key).toBe("push.error.notAGateway");
    expect(t.push.state).toMatchObject({ gateway: null, attention: null });
    t.push.dispose();
  });
});

describe("taps for another account", () => {
  it("end after the SDK's short grace, not after the whole account timeout", async () => {
    const t = tab({ relays: fakeRelays({}) });
    await t.push.setAccount(getPublicKey(generateSecretKey()));
    await t.push.start();
    const click = new Promise<NotificationClick>((r) =>
      t.push.onNotificationClick(r),
    );
    const at = Date.now();
    await t.push.handleMessage({
      type: "nostr-push:click",
      notification: {
        gateway: t.gateway.origin,
        api: `${t.gateway.origin}/api`,
        sub: "sub1",
        to: t.signer.pubkey,
        type: "event",
        id: "a".repeat(64),
        kind: 1,
        category: "reply",
      },
    });
    expect((await click).failure).toBe("otherAccount");
    // lumilumi passes no tapTimeouts: the default account wait is 10 s.
    expect(Date.now() - at).toBeLessThan(3_000);
    t.push.dispose();
  });
});
