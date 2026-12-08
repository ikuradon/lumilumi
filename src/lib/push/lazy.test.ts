import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hex = "ab".repeat(32);

/** The manager `./manager` creates, as far as `./lazy` uses it. */
const fake = () => ({
  setAccount: vi.fn(async (_account: string | null | undefined) => {}),
  handleMessage: vi.fn(async (_data: unknown) => true),
  // A start() that has not ended (its upkeep waiting for the lock or the network).
  start: vi.fn(() => new Promise<void>(() => {})),
});
let manager: ReturnType<typeof fake> | undefined;

const createPush = vi.fn(() => manager);
const routeClicks = vi.fn();
vi.mock("./manager", () => ({
  createPush: () => createPush(),
  routeClicks: (push: unknown) => routeClicks(push),
}));

const click = { type: "nostr-push:click", notification: { type: "test" } };

beforeEach(() => {
  vi.resetModules();
  routeClicks.mockClear();
  manager = fake();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("followPushAccount", () => {
  it("tells the manager lumilumi's account, also from before it was loaded", async () => {
    const lazy = await import("./lazy");
    lazy.followPushAccount(hex);
    await lazy.loadPush();
    expect(manager?.setAccount).toHaveBeenLastCalledWith(hex);
    lazy.followPushAccount("");
    expect(manager?.setAccount).toHaveBeenLastCalledWith(null);
    lazy.followPushAccount(undefined);
    expect(manager?.setAccount).toHaveBeenLastCalledWith(undefined);
  });

  it("anything but a lowercase hex pubkey is no account (the manager takes hex only)", async () => {
    const lazy = await import("./lazy");
    await lazy.loadPush();
    lazy.followPushAccount("npub1xyz");
    expect(manager?.setAccount).toHaveBeenLastCalledWith(null);
    lazy.followPushAccount(hex.toUpperCase());
    expect(manager?.setAccount).toHaveBeenLastCalledWith(null);
  });

  it("unknown until told (settings not loaded yet)", async () => {
    const lazy = await import("./lazy");
    await lazy.loadPush();
    expect(manager?.setAccount).toHaveBeenCalledWith(undefined);
  });
});

describe("Service Worker messages", () => {
  const listen = async () => {
    const sw = new EventTarget() as EventTarget & { startMessages: () => void };
    sw.startMessages = vi.fn();
    vi.stubGlobal("navigator", { serviceWorker: sw });
    const lazy = await import("./lazy");
    lazy.listenPushMessages();
    const post = (data: unknown) =>
      sw.dispatchEvent(new MessageEvent("message", { data }));
    return { lazy, sw, post };
  };

  it("starts the messages only after its listener is added", async () => {
    const { sw } = await listen();
    expect(sw.startMessages).toHaveBeenCalledOnce();
  });

  it("a message before the manager loaded loads it and is handled once start() was called", async () => {
    const { lazy, post } = await listen();
    post(click);
    const push = await lazy.loadPush();
    expect(push).toBe(manager);
    // start() has not ended (its upkeep may wait for the lock): the tap is not held back.
    expect(manager?.start).toHaveBeenCalledOnce();
    expect(manager?.handleMessage).toHaveBeenCalledExactlyOnceWith(click);
    post(click);
    expect(manager?.handleMessage).toHaveBeenCalledTimes(2);
  });

  it("a failed load keeps the messages; the next load delivers them once", async () => {
    const { lazy, post } = await listen();
    const loaded = manager;
    createPush.mockImplementationOnce(() => {
      throw new Error("chunk");
    });
    post(click);
    expect(await lazy.loadPush()).toBeUndefined();
    expect(await lazy.loadPush()).toBe(loaded);
    expect(loaded?.handleMessage).toHaveBeenCalledExactlyOnceWith(click);
  });

  it("ignores other messages (the share target's)", async () => {
    const { lazy, post } = await listen();
    post({ title: "shared", text: "hi" });
    await lazy.loadPush();
    expect(manager?.handleMessage).not.toHaveBeenCalled();
    expect(manager?.start).toHaveBeenCalledOnce();
  });

  it("one manager for every caller; none where push cannot work", async () => {
    const lazy = await import("./lazy");
    const [a, b] = await Promise.all([lazy.loadPush(), lazy.loadPush()]);
    expect(a).toBe(b);
    expect(manager?.start).toHaveBeenCalledOnce();
    vi.resetModules();
    manager = undefined;
    expect(await (await import("./lazy")).loadPush()).toBeUndefined();
  });
});

describe("pushRouterReady", () => {
  it("clicks reach the router only once it is ready and the manager is loaded, once", async () => {
    const lazy = await import("./lazy");
    await lazy.loadPush();
    // Before the router is ready the manager keeps its clicks.
    expect(routeClicks).not.toHaveBeenCalled();
    lazy.pushRouterReady();
    expect(routeClicks).toHaveBeenCalledExactlyOnceWith(manager);
    lazy.pushRouterReady();
    await lazy.loadPush();
    expect(routeClicks).toHaveBeenCalledOnce();
  });

  it("a router ready before the manager loaded gets its clicks once it is", async () => {
    const lazy = await import("./lazy");
    lazy.pushRouterReady();
    expect(routeClicks).not.toHaveBeenCalled();
    await lazy.loadPush();
    expect(routeClicks).toHaveBeenCalledExactlyOnceWith(manager);
  });
});
