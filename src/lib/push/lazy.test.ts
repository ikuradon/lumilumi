import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hex = "ab".repeat(32);

/** The manager `./manager` creates, as far as `./lazy` uses it. */
const fake = () => {
  let started = () => {};
  return {
    setAccount: vi.fn(async (_account: string | null | undefined) => {}),
    handleMessage: vi.fn(async (_data: unknown) => true),
    start: vi.fn(() => new Promise<void>((r) => (started = r))),
    started: () => started(),
  };
};
let manager: ReturnType<typeof fake> | undefined;

vi.mock("./manager", () => ({ createPush: () => manager }));

const click = { type: "nostr-push:click", notification: { type: "test" } };

beforeEach(() => {
  vi.resetModules();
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

  it("a message before the manager loaded loads it and is handled once start() ran", async () => {
    const { lazy, post } = await listen();
    post(click);
    const push = await lazy.loadPush();
    expect(push).toBe(manager);
    expect(manager?.handleMessage).not.toHaveBeenCalled();
    manager?.started();
    await vi.waitFor(() =>
      expect(manager?.handleMessage).toHaveBeenCalledWith(click),
    );
    post(click);
    expect(manager?.handleMessage).toHaveBeenCalledTimes(2);
  });

  it("ignores other messages (the share target's)", async () => {
    const { lazy, post } = await listen();
    post({ title: "shared", text: "hi" });
    await lazy.loadPush();
    manager?.started();
    await new Promise((r) => setTimeout(r, 0));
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
