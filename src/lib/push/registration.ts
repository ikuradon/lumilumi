/**
 * nostr-push registration flows for lumilumi: enable, disable, category edits and the
 * start-up upkeep. Every browser and app dependency is injected (see `PushEnv`), so the
 * flows run in unit tests with a `MemoryRecordStore` and a fake gateway.
 */
import {
  type CreateResult,
  type GatewayMetadata,
  type NostrPushClient,
  NostrPushError,
  type PushSubscriptionJson,
  type RecordStore,
  retryRetiredDeletes,
  type Settings,
  subscribeWithKey,
  UnsupportedGatewayError,
} from "@nostr-push/sdk";
import {
  adoptSettings,
  advertisedOnly,
  categoryChange,
  emptyPushPrefs,
  type KeyValueStorage,
  loadPushPrefs,
  type PushPrefs,
  savePushPrefs,
} from "./prefs";

export type PushClient = Pick<
  NostrPushClient,
  | "origin"
  | "metadata"
  | "api"
  | "pubkey"
  | "create"
  | "read"
  | "modify"
  | "renew"
  | "replaceEndpoint"
  | "remove"
  | "reconcile"
  | "test"
>;

export type PushManagerLike = Parameters<typeof subscribeWithKey>[0];

export interface PushEnv {
  store: RecordStore;
  storage: KeyValueStorage;
  /** A client for a gateway (signer = the app's NIP-07 signer). */
  client: (gateway: string) => PushClient;
  /** The Service Worker's push manager (rejects when no worker becomes ready in time). */
  pushManager: () => Promise<PushManagerLike>;
  /** `Notification.permission`, or `"unsupported"`. */
  permission: () => string;
  fetch?: typeof fetch;
  log?: (message: string, error?: unknown) => void;
}

/** A flow refused for a reason the settings screen explains. */
export class PushFlowError extends Error {
  readonly reason: "permission" | "account" | "not-enabled";
  constructor(reason: PushFlowError["reason"]) {
    super(`push: ${reason}`);
    this.name = "PushFlowError";
    this.reason = reason;
  }
}

const FLOW_ERROR_KEYS: Record<PushFlowError["reason"], string> = {
  permission: "push.error.permission",
  account: "push.error.account",
  "not-enabled": "push.error.notEnabled",
};

/** i18n key and parameters for an error shown on the settings screen. */
export const pushErrorText = (
  e: unknown,
): { key: string; params?: Record<string, string> } => {
  if (e instanceof PushFlowError) {
    return { key: FLOW_ERROR_KEYS[e.reason] };
  }
  if (e instanceof UnsupportedGatewayError) {
    return { key: "push.error.unsupportedGateway" };
  }
  if (e instanceof NostrPushError) {
    return {
      key: "push.error.gateway",
      params: { status: String(e.status), code: e.code ?? "" },
    };
  }
  return {
    key: "push.error.generic",
    params: { message: e instanceof Error ? e.message : String(e) },
  };
};

/** Resolves `p`, or rejects after `ms`. */
export const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

const isPushError = (e: unknown, status: number, code?: string): boolean =>
  e instanceof NostrPushError &&
  e.status === status &&
  (code === undefined || e.code === code);

/**
 * Invariant: at most one non-retired record per (gateway api, account). Every other one is
 * retired (its delete is retried by `retryRetiredDeletes`). Returns how many were retired.
 */
export const retireOthers = async (
  store: RecordStore,
  api: string,
  account: string,
  keepSub: string,
): Promise<number> => {
  let n = 0;
  for (const r of await store.listRecords()) {
    if (
      r.gateway === api &&
      r.to === account &&
      !r.retired &&
      r.sub !== keepSub
    ) {
      await store.putRecord({ ...r, retired: true });
      n++;
    }
  }
  return n;
};

/** Retires the record of `sub` for `account` (any gateway). */
const retireSub = async (
  store: RecordStore,
  sub: string,
  account: string,
): Promise<void> => {
  for (const r of await store.listRecords()) {
    if (r.sub === sub && r.to === account && !r.retired) {
      await store.putRecord({ ...r, retired: true });
    }
  }
};

/** Create (or re-create), retire older records and adopt the gateway's stored settings. */
const createAndAdopt = async (
  env: PushEnv,
  client: PushClient,
  prefs: PushPrefs,
  account: string,
  subscription: PushSubscriptionJson,
  meta: GatewayMetadata,
): Promise<{ prefs: PushPrefs; result: CreateResult }> => {
  const categories = prefs.categories
    ? advertisedOnly(prefs.categories, meta.preferences.categories)
    : undefined;
  const result = await client.create({
    subscription,
    vapidPublicKey: meta.vapid_public_key,
    ...(categories
      ? {
          preferences: {
            categories: categories as NonNullable<
              Settings["preferences"]["categories"]
            >,
          },
        }
      : {}),
  });
  await retireOthers(
    env.store,
    await client.api(),
    account,
    result.settings.id,
  );
  const next = adoptSettings(
    {
      ...prefs,
      gateway: client.origin,
      account,
      endpoint: subscription.endpoint,
      vapidPublicKey: meta.vapid_public_key,
    },
    result.settings,
  );
  savePushPrefs(env.storage, next);
  return { prefs: next, result };
};

/**
 * Move the current subscription to a new endpoint (`PUT /endpoint`). `404` → create (the old
 * record is retired); `409 endpoint_exists` → delete the other id and retry once.
 */
const replaceOrCreate = async (
  env: PushEnv,
  client: PushClient,
  prefs: PushPrefs,
  account: string,
  subscription: PushSubscriptionJson,
  meta: GatewayMetadata,
): Promise<"replaced" | "created"> => {
  const sub = prefs.sub as string;
  for (let attempt = 0; ; attempt++) {
    try {
      await client.replaceEndpoint(sub, subscription, {
        vapidPublicKey: meta.vapid_public_key,
      });
      savePushPrefs(env.storage, {
        ...prefs,
        endpoint: subscription.endpoint,
        vapidPublicKey: meta.vapid_public_key,
      });
      return "replaced";
    } catch (e) {
      if (isPushError(e, 404) || isPushError(e, 401, "invalid_token")) {
        await createAndAdopt(env, client, prefs, account, subscription, meta);
        return "created";
      }
      const other = (e as NostrPushError).body?.id;
      if (
        attempt === 0 &&
        isPushError(e, 409, "endpoint_exists") &&
        typeof other === "string" &&
        other !== sub
      ) {
        await client.remove(other);
        continue;
      }
      throw e;
    }
  }
};

// ---------------------------------------------------------------------------
// Settings screen flows (foreground, after a user action)

export interface EnableInput {
  gateway: string;
  /** The logged-in account (`lumiSetting.value.pubkey`). */
  account: string;
  categories?: string[];
  requestPermission: () => Promise<string>;
}

/**
 * Enable on a user tap (GUIDE §4 order): permission → push subscription → create. The
 * signer must be the logged-in account (records are keyed by the signer's pubkey).
 */
export const enablePush = async (
  env: PushEnv,
  input: EnableInput,
): Promise<{ prefs: PushPrefs; settings: Settings }> => {
  if ((await input.requestPermission()) !== "granted") {
    throw new PushFlowError("permission");
  }
  const client = env.client(input.gateway);
  const meta = await client.metadata();
  const pm = await env.pushManager();
  const { subscription } = await subscribeWithKey(pm, meta.vapid_public_key);
  if ((await client.pubkey()) !== input.account) {
    throw new PushFlowError("account");
  }
  const base: PushPrefs = {
    ...emptyPushPrefs(),
    enabled: true,
    gateway: client.origin,
    account: input.account,
    ...(input.categories ? { categories: input.categories } : {}),
  };
  const { prefs, result } = await createAndAdopt(
    env,
    client,
    base,
    input.account,
    subscription,
    meta,
  );
  return { prefs, settings: result.settings };
};

/**
 * Disable (also used to drop a registration of another account): turned off locally first,
 * the record is retired and deleted with its bearer token (no signer needed; retried on
 * every start if the gateway is unreachable), then the browser subscription is dropped
 * unless another current record still uses it.
 */
export const disablePush = async (
  env: PushEnv,
): Promise<{ pendingDeletes: number }> => {
  const prefs = loadPushPrefs(env.storage);
  savePushPrefs(env.storage, {
    enabled: false,
    ...(prefs.gateway ? { gateway: prefs.gateway } : {}),
  });
  if (prefs.sub && prefs.account) {
    await retireSub(env.store, prefs.sub, prefs.account);
  }
  const pendingDeletes = await retryRetiredDeletes(env.store, env.fetch);
  const others = (await env.store.listRecords()).some((r) => !r.retired);
  if (!others) {
    try {
      const pm = await env.pushManager();
      await (await pm.getSubscription())?.unsubscribe();
    } catch (e) {
      env.log?.("push: unsubscribe failed", e);
    }
  }
  return { pendingDeletes };
};

const currentClient = (
  env: PushEnv,
  prefs: PushPrefs,
  account: string,
): PushClient => {
  if (!prefs.enabled || !prefs.gateway || !prefs.sub) {
    throw new PushFlowError("not-enabled");
  }
  if (prefs.account !== account) {
    throw new PushFlowError("account");
  }
  return env.client(prefs.gateway);
};

/** Reads the stored settings from the gateway (NIP-98) and adopts them. */
export const readPushSettings = async (
  env: PushEnv,
  account: string,
): Promise<Settings> => {
  const prefs = loadPushPrefs(env.storage);
  const client = currentClient(env, prefs, account);
  const settings = await client.read(prefs.sub as string);
  savePushPrefs(env.storage, adoptSettings(prefs, settings));
  return settings;
};

/** Changes only `categories`; the other preference members are kept. */
export const editCategories = async (
  env: PushEnv,
  account: string,
  categories: string[],
): Promise<Settings> => {
  const prefs = loadPushPrefs(env.storage);
  const client = currentClient(env, prefs, account);
  const settings = await client.modify(prefs.sub as string, (cur) =>
    categoryChange(cur, categories),
  );
  savePushPrefs(env.storage, adoptSettings(prefs, settings));
  return settings;
};

export const sendTestPush = async (
  env: PushEnv,
  account: string,
): Promise<void> => {
  const prefs = loadPushPrefs(env.storage);
  await currentClient(env, prefs, account).test(prefs.sub as string);
};

// ---------------------------------------------------------------------------
// Start-up upkeep (C2)

export type UpkeepOutcome =
  | "no-gateway"
  | "disabled"
  | "permission"
  | "account-mismatch"
  | "no-signer"
  | "created"
  | "replaced"
  | "reconciled"
  | "deferred"
  | "error";

export interface UpkeepInput {
  /** The logged-in account (`lumiSetting.value.pubkey`). */
  currentPubkey: string;
  /**
   * Account of the signer session restored by nostr-login, without asking the signer
   * (`undefined` when logged out: the signer would open the login screen).
   */
  sessionPubkey: () => string | undefined;
  signerTimeoutMs?: number;
}

export interface UpkeepResult {
  outcome: UpkeepOutcome;
  pendingDeletes?: number;
}

/**
 * Start-up upkeep: never prompts and never blocks the app. Only when enabled locally, with
 * permission granted and the signer being the registered account: refresh metadata, make
 * sure the browser subscription uses the gateway key, then create (no current record),
 * replace the endpoint (endpoint or key changed) or reconcile (renew) and recover from the
 * renew failures that need the foreground. Retired deletes are retried in every case.
 */
export const runStartupUpkeep = async (
  env: PushEnv,
  input: UpkeepInput,
): Promise<UpkeepResult> => {
  const prefs = loadPushPrefs(env.storage);
  if (!prefs.gateway) {
    return { outcome: "no-gateway" };
  }
  let outcome: UpkeepOutcome;
  try {
    outcome = await upkeep(env, prefs, input);
  } catch (e) {
    env.log?.("push: start-up upkeep failed", e);
    outcome = "error";
  }
  let pendingDeletes: number | undefined;
  try {
    pendingDeletes = await retryRetiredDeletes(env.store, env.fetch);
  } catch (e) {
    env.log?.("push: retired deletes failed", e);
  }
  return {
    outcome,
    ...(pendingDeletes !== undefined ? { pendingDeletes } : {}),
  };
};

const upkeep = async (
  env: PushEnv,
  prefs: PushPrefs,
  input: UpkeepInput,
): Promise<UpkeepOutcome> => {
  if (!prefs.enabled) {
    return "disabled";
  }
  if (env.permission() !== "granted") {
    return "permission";
  }
  const account = prefs.account;
  if (!account || input.currentPubkey !== account) {
    return "account-mismatch";
  }
  if (input.sessionPubkey() !== account) {
    return "no-signer";
  }
  const client = env.client(prefs.gateway as string);
  try {
    const pubkey = await withTimeout(
      client.pubkey(),
      input.signerTimeoutMs ?? 3000,
    );
    if (pubkey !== account) {
      return "no-signer";
    }
  } catch {
    return "no-signer";
  }

  const meta = await client.metadata(true);
  const api = await client.api();
  const pm = await env.pushManager();
  let { subscription } = await subscribeWithKey(pm, meta.vapid_public_key);

  const rec = prefs.sub
    ? await env.store.getRecord(api, prefs.sub, account)
    : undefined;
  if (!rec || rec.retired) {
    await createAndAdopt(env, client, prefs, account, subscription, meta);
    return "created";
  }
  await retireOthers(env.store, api, account, rec.sub);

  if (
    subscription.endpoint !== prefs.endpoint ||
    meta.vapid_public_key !== prefs.vapidPublicKey ||
    rec.endpointNeedsUpdate
  ) {
    return replaceOrCreate(env, client, prefs, account, subscription, meta);
  }

  const { failed } = await client.reconcile({ subscription });
  if (!failed.includes(rec.sub)) {
    return "reconciled";
  }
  try {
    await client.renew(rec.sub);
    return "reconciled";
  } catch (e) {
    if (isPushError(e, 404) || isPushError(e, 401, "invalid_token")) {
      await createAndAdopt(env, client, prefs, account, subscription, meta);
      return "created";
    }
    if (isPushError(e, 409, "gone")) {
      // The push endpoint itself is dead: get a new one, then move the subscription.
      await (await pm.getSubscription())?.unsubscribe();
      ({ subscription } = await subscribeWithKey(pm, meta.vapid_public_key));
      return replaceOrCreate(env, client, prefs, account, subscription, meta);
    }
    // Offline, 5xx, rate limits: try again on the next start.
    env.log?.("push: renew deferred", e);
    return "deferred";
  }
};
