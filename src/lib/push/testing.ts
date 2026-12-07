/**
 * Test doubles for the push code (used only by `*.test.ts`): an in-memory NIP-WP gateway
 * behind a fake `fetch`, a fake `PushManager`, a nostr-tools NIP-07 signer and a push
 * manager wired to them.
 */
import type {
  EventFetcher,
  Nip07Signer,
  NostrEvent,
  RecordStore,
  Settings,
} from "@nostr-push/sdk";
import {
  createNostrPush,
  type NostrPush,
  type NostrPushCoreOptions,
  type PushManagerLike,
} from "@nostr-push/sdk/manager/core";
import { verifyEvent } from "@nostr-push/sdk/verify";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const randomBytes = (n: number): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(n));

/** A P-256-shaped public key (65 bytes, uncompressed point prefix). */
export const fakeVapidKey = (): string => {
  const b = randomBytes(65);
  b[0] = 4;
  return b64url(b);
};

export interface TestSigner extends Nip07Signer {
  pubkey: string;
}

export const testSigner = (
  sk: Uint8Array = generateSecretKey(),
): TestSigner => {
  const pubkey = getPublicKey(sk);
  return {
    pubkey,
    getPublicKey: async () => pubkey,
    signEvent: async (t) => finalizeEvent(t, sk),
  };
};

interface StoredSub {
  pubkey: string;
  endpoint: string;
  token: string;
  settings: Settings;
}

type Handler = { status: number; body?: unknown } | "offline";

/** In-memory gateway. Paths are matched as `<METHOD> <path below api>`. */
export class FakeGateway {
  readonly origin = "https://gw.example.com";
  readonly api = "https://gw.example.com/api";
  vapid = fakeVapidKey();
  categories = ["dm", "reply", "mention", "repost", "reaction", "zap"];
  readonly subs = new Map<string, StoredSub>();
  /** Every request as `<METHOD> <path>` (path below `api`, or the well-known path). */
  readonly calls: string[] = [];
  /** Request bodies, same order as `calls`. */
  readonly bodies: unknown[] = [];
  readonly #overrides: { match: string; handler: Handler; once: boolean }[] =
    [];
  #n = 0;

  /** Answer requests whose `<METHOD> <path>` starts with `match`. */
  override(match: string, handler: Handler, once = true): void {
    this.#overrides.push({ match, handler, once });
  }

  readonly #holds: { match: string; gate: Promise<void> }[] = [];

  /**
   * Holds the next request starting with `match` until `release()`; `reached` resolves
   * when that request has arrived.
   */
  hold(match: string): { reached: Promise<void>; release: () => void } {
    let release = () => {};
    let arrived = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (arrived = r));
    this.#holds.push({
      match,
      gate: gate.then(() => undefined),
    });
    this.#arrivals.set(match, arrived);
    return { reached, release };
  }

  readonly #arrivals = new Map<string, () => void>();

  /** Adds a subscription as if created earlier (for example by another device). */
  seed(
    pubkey: string,
    endpoint: string,
    prefs?: Partial<Settings["preferences"]>,
  ): StoredSub {
    const id = `sub${++this.#n}xxxxxxxxxxxxxxxxxx`;
    const s: StoredSub = {
      pubkey,
      endpoint,
      token: `tok${this.#n}`,
      settings: {
        id,
        label: null,
        status: "active",
        generation: 1,
        create_id: null,
        expires_at: 2_000_000_000,
        vapid_public_key: this.vapid,
        endpoint_origin: new URL(endpoint).origin,
        preferences: { ...this.#fill(undefined), ...prefs },
        relays: { attached: true } as Settings["relays"],
        callbacks: {},
        unsupported: [],
        has_private_mutes: false,
        lists: [],
      },
    };
    this.subs.set(id, s);
    return s;
  }

  #fill(
    p: Partial<Settings["preferences"]> | undefined,
  ): Settings["preferences"] {
    return {
      categories: (p?.categories ??
        this.categories.filter(
          (c) => c !== "dm",
        )) as Settings["preferences"]["categories"],
      from: p?.from ?? "all",
      mutes: p?.mutes ?? {},
      public_mute_list: p?.public_mute_list ?? true,
    };
  }

  metadata() {
    return {
      version: "1",
      name: "Test gateway",
      api: this.api,
      pubkey: "f".repeat(64),
      vapid_public_key: this.vapid,
      watches_external: false,
      accepts_nip9a: false,
      attached_relays: ["wss://relay.example.com/"],
      access: "open",
      limits: {},
      preferences: {
        categories: this.categories,
        from: ["all", "follows", "none"],
        mutes: ["pubkeys", "words", "threads"],
        private_mutes: false,
      },
      features: [],
    };
  }

  readonly fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.href.startsWith(this.api)
      ? url.href.slice(this.api.length)
      : url.pathname;
    const key = `${method} ${path}`;
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push(key);
    this.bodies.push(body);
    const h = this.#holds.findIndex((x) => key.startsWith(x.match));
    if (h >= 0) {
      const { match, gate } = this.#holds[h];
      this.#holds.splice(h, 1);
      this.#arrivals.get(match)?.();
      await gate;
    }
    const i = this.#overrides.findIndex((o) => key.startsWith(o.match));
    if (i >= 0) {
      const o = this.#overrides[i];
      if (o.once) {
        this.#overrides.splice(i, 1);
      }
      if (o.handler === "offline") {
        throw new TypeError("network error");
      }
      return json(o.handler.status, o.handler.body);
    }
    const headers = new Headers(init?.headers);
    return this.#route(method, path, body, headers.get("Authorization") ?? "");
  }) as typeof fetch;

  #route(method: string, path: string, body: any, auth: string): Response {
    if (method === "GET" && path === "/.well-known/nostr-push.json") {
      return json(200, this.metadata());
    }
    const nip98 = auth.startsWith("Nostr ")
      ? (JSON.parse(atob(auth.slice(6))) as { pubkey: string }).pubkey
      : undefined;
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : undefined;
    if (method === "POST" && path === "/subscriptions") {
      if (!nip98) return json(401, { error: "auth" });
      const same = [...this.subs.values()].find(
        (s) => s.pubkey === nip98 && s.endpoint === body.endpoint,
      );
      if (same) {
        same.token = `tok-re${++this.#n}`;
        same.settings = {
          ...same.settings,
          status: "active",
          vapid_public_key: body.vapid_public_key,
        };
        return json(200, { ...same.settings, token: same.token });
      }
      const s = this.seed(nip98, body.endpoint, this.#fill(body.preferences));
      s.settings = {
        ...s.settings,
        create_id: body.create_id,
        vapid_public_key: body.vapid_public_key,
      };
      return json(201, { ...s.settings, token: s.token });
    }
    const m = /^\/subscriptions\/([^/]+)(\/[a-z]+)?$/.exec(path);
    if (!m) return json(404, { error: "not_found" });
    const sub = this.subs.get(decodeURIComponent(m[1]));
    const action = m[2] ?? "";
    const owner = sub && nip98 === sub.pubkey;
    const tokenOk = sub && bearer === sub.token;
    if (!sub) return json(404, { error: "not_found" });
    if (bearer !== undefined && !tokenOk)
      return json(401, { error: "invalid_token" });
    if (!owner && !tokenOk) return json(404, { error: "not_found" });
    switch (`${method} ${action}`) {
      case "GET ":
        return owner
          ? json(200, sub.settings)
          : json(404, { error: "not_found" });
      case "PATCH ": {
        if (!owner) return json(404, { error: "not_found" });
        if (body.generation !== sub.settings.generation + 1) {
          return json(409, {
            error: "generation",
            generation: sub.settings.generation,
          });
        }
        sub.settings = {
          ...sub.settings,
          generation: body.generation,
          ...(body.preferences
            ? { preferences: this.#fill(body.preferences) }
            : {}),
        };
        return json(200, sub.settings);
      }
      case "DELETE ":
        this.subs.delete(sub.settings.id);
        return new Response(null, { status: 204 });
      case "POST /renew":
        if (sub.settings.status === "gone") return json(409, { error: "gone" });
        return json(200, { expires_at: 2_100_000_000 });
      case "PUT /endpoint": {
        const other = [...this.subs.values()].find(
          (s) =>
            s !== sub &&
            s.pubkey === sub.pubkey &&
            s.endpoint === body.endpoint,
        );
        if (other)
          return json(409, { error: "endpoint_exists", id: other.settings.id });
        sub.endpoint = body.endpoint;
        sub.settings = {
          ...sub.settings,
          status: "active",
          vapid_public_key: body.vapid_public_key,
        };
        return json(200, {
          status: "active",
          expires_at: sub.settings.expires_at,
        });
      }
      case "POST /test":
        return new Response(null, { status: 204 });
      default:
        return json(404, { error: "not_found" });
    }
  }
}

const json = (status: number, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A browser `PushSubscription` stand-in. */
export class FakePushSubscription {
  readonly endpoint: string;
  readonly options: { applicationServerKey: ArrayBuffer };
  readonly #p256dh = randomBytes(65);
  readonly #auth = randomBytes(16);
  readonly #pm: FakePushManager;
  constructor(endpoint: string, key: Uint8Array, pm: FakePushManager) {
    this.endpoint = endpoint;
    this.options = { applicationServerKey: key.slice().buffer };
    this.#pm = pm;
  }
  getKey(name: "p256dh" | "auth"): ArrayBuffer {
    return (name === "p256dh" ? this.#p256dh : this.#auth).slice().buffer;
  }
  async unsubscribe(): Promise<boolean> {
    if (this.#pm.subscription === this) {
      this.#pm.subscription = null;
    }
    return true;
  }
}

export class FakePushManager implements PushManagerLike {
  subscription: FakePushSubscription | null = null;
  /** Calls of `getSubscription` and `subscribe`. */
  calls = 0;
  /** Calls of `subscribe` only. */
  subscribes = 0;
  #n = 0;
  #hold: Promise<void> | undefined;
  #arrived: (() => void) | undefined;

  /** Holds the next `subscribe` (before it creates anything) until `release()`. */
  holdSubscribe(): { reached: Promise<void>; release: () => void } {
    let release = () => {};
    this.#hold = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (this.#arrived = r));
    return { reached, release };
  }

  async getSubscription() {
    this.calls++;
    return this.subscription;
  }
  async subscribe(opts: { applicationServerKey: Uint8Array<ArrayBuffer> }) {
    this.calls++;
    this.subscribes++;
    const hold = this.#hold;
    if (hold) {
      this.#hold = undefined;
      this.#arrived?.();
      await hold;
    }
    this.subscription = new FakePushSubscription(
      `https://push.example.net/send/${++this.#n}`,
      opts.applicationServerKey,
      this,
    );
    return this.subscription;
  }
}

/** `localStorage` stand-in. */
export class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
}

/** A fetcher that serves `events` per relay URL; `asked` records each query's relays. */
export const fakeFetcher = (
  events: Record<string, NostrEvent[]>,
  asked: string[][] = [],
): EventFetcher => ({
  query: async function* (filter, relays) {
    asked.push([...relays]);
    for (const relay of relays) {
      for (const event of events[relay] ?? []) {
        if (!filter.ids || filter.ids.includes(event.id)) {
          yield { event, relay };
        }
      }
    }
  },
});

/**
 * A push manager on the fakes: no Web Locks, BroadcastChannel or window listeners, the
 * Service Worker messages and the cold tap forwarded by the test.
 */
export const testPush = (
  o: {
    gw: FakeGateway;
    pm: FakePushManager;
    store: RecordStore;
    signer?: Nip07Signer;
    permission?: "default" | "granted" | "denied";
    href?: string;
  } & Partial<NostrPushCoreOptions>,
): NostrPush => {
  const { gw, pm, store, signer, permission = "granted", href, ...rest } = o;
  const notification = {
    permission,
    requestPermission: async () => notification.permission,
  };
  return createNostrPush({
    verifier: verifyEvent,
    store,
    signer,
    listen: { serviceWorkerMessages: false, coldTap: false },
    ...rest,
    platform: {
      support: () => "supported",
      serviceWorker: {
        ready: Promise.resolve({ pushManager: pm }),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      notification,
      permissions: undefined,
      locks: undefined,
      broadcastChannel: undefined,
      document: undefined,
      window: undefined,
      location: href ? { href } : undefined,
      history: undefined,
      webSocket: undefined,
      fetch: gw.fetch,
      now: () => Date.now(),
      ...rest.platform,
    },
  });
};
