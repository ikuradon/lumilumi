/**
 * nostr-push registration flows for lumilumi: enable, disable, category edits, the
 * start-up upkeep and its foreground repair. Every browser and app dependency is injected
 * (see `PushEnv`), so the flows run in unit tests with a `MemoryRecordStore` and a fake
 * gateway.
 *
 * Concurrency: every flow that changes the registration runs under one shared lock
 * (`PushEnv.lock`, Web Locks across tabs in the browser). Disable records its intent
 * (`enabled: false`, `epoch + 1`) before it waits for the lock; an operation that started
 * under an older epoch never commits its prefs and retires what it created.
 */
import {
  type CreateResult,
  EndpointExistsError,
  type GatewayMetadata,
  type Nip07Signer,
  type NostrPushClient,
  NostrPushError,
  type PushSubscriptionJson,
  type RecordStore,
  retryRetiredDeletes,
  type Settings,
  SignerMismatchError,
  subscribeWithKey,
  subscriptionJson,
  subscriptionVapidKey,
  UnsupportedGatewayError,
} from "@nostr-push/sdk";
import { canonicalBase64url, ERROR_CODES } from "@nostr-push/protocol";
import { type Event as SignedEvent, verifyEvent } from "nostr-tools";
import {
  adoptSettings,
  advertisedOnly,
  categoryChange,
  type KeyValueStorage,
  loadPushPrefs,
  type PushPrefs,
  savePushPrefs,
} from "./prefs";

export type PushClient = Pick<
  NostrPushClient,
  | "origin"
  | "signer"
  | "metadata"
  | "api"
  | "pubkey"
  | "create"
  | "read"
  | "modify"
  | "replaceEndpoint"
  | "reconcile"
  | "test"
>;

export type PushManagerLike = Parameters<typeof subscribeWithKey>[0];

/** Runs `fn` exclusively (one registration change at a time). */
export type PushLock = <T>(fn: () => Promise<T>) => Promise<T>;

/** An in-process lock (FIFO). */
export const localLock = (): PushLock => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
};

export interface PushEnv {
  store: RecordStore;
  storage: KeyValueStorage;
  /**
   * A client for a gateway. Without `signer`: the app's NIP-07 signer (may prompt). With
   * `signer`: that signer (start-up upkeep passes a prompt-free one).
   */
  client: (gateway: string, signer?: Nip07Signer) => PushClient;
  /** The Service Worker's push manager (rejects when no worker becomes ready in time). */
  pushManager: () => Promise<PushManagerLike>;
  /** `Notification.permission`, or `"unsupported"`. */
  permission: () => string;
  /** Shared mutation lock (default: one in-process lock for all envs). */
  lock?: PushLock;
  fetch?: typeof fetch;
  /** Gets only an operation name and a safe error summary (`safeError`). */
  log?: (message: string, error?: string) => void;
}

const sharedLocalLock = localLock();
const lockOf = (env: PushEnv): PushLock => env.lock ?? sharedLocalLock;

/** A flow refused for a reason the settings screen explains. */
export class PushFlowError extends Error {
  readonly reason:
    "permission" | "account" | "not-enabled" | "stale" | "cancelled" | "retry";
  constructor(reason: PushFlowError["reason"]) {
    super(`push: ${reason}`);
    this.name = "PushFlowError";
    this.reason = reason;
  }
}

/** Thrown by the start-up signer: the step needs the user's signer (foreground). */
export class NeedsSignerError extends Error {
  constructor() {
    super("push: signer needed");
    this.name = "NeedsSignerError";
  }
}

/**
 * A signer for start-up upkeep: it knows the registered account (records are keyed by it)
 * but never signs, so nothing can open signer or login UI.
 */
export const promptFreeSigner = (account: string): Nip07Signer => ({
  getPublicKey: async () => account,
  signEvent: async () => {
    throw new NeedsSignerError();
  },
});

/**
 * The app signer bound to one account: `getPublicKey` refuses (`account`) when the live
 * signer is another account, and every signed event (NIP-98) is checked to be a valid
 * event of `account` before it is used. A signer switch after Load can then never create
 * or change a registration for another account.
 */
export const boundSigner = (
  signer: Nip07Signer,
  account: string,
  /** The logged-in account now (`lumiSetting`), checked on every call when given. */
  currentAccount?: () => string,
): Nip07Signer => ({
  getPublicKey: async () => {
    if (currentAccount && currentAccount() !== account) {
      throw new PushFlowError("account");
    }
    if ((await signer.getPublicKey()) !== account) {
      throw new PushFlowError("account");
    }
    return account;
  },
  signEvent: async (template) => {
    const event = await signer.signEvent(template);
    if (
      (currentAccount && currentAccount() !== account) ||
      event?.pubkey !== account ||
      !verifyEvent(structuredClone(event) as SignedEvent)
    ) {
      throw new PushFlowError("account");
    }
    return event;
  },
});

const FLOW_ERROR_KEYS: Record<PushFlowError["reason"], string> = {
  permission: "push.error.permission",
  account: "push.error.account",
  "not-enabled": "push.error.notEnabled",
  stale: "push.error.stale",
  cancelled: "push.error.cancelled",
  retry: "push.error.retry",
};

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/** A NIP-WP error code, or "" for anything else (never gateway-chosen text). */
const safeCode = (code: string | undefined): string =>
  code && KNOWN_CODES.has(code) ? code : "";

/** Operation-safe error summary for logs: never bodies, messages or objects. */
export const safeError = (e: unknown): string => {
  if (e instanceof NostrPushError) {
    return `gateway ${e.status} ${safeCode(e.code)}`.trim();
  }
  if (e instanceof PushFlowError) {
    return e.reason;
  }
  if (e instanceof Error) {
    return /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
  }
  return "unknown";
};

/** i18n key and parameters for an error shown on the settings screen. */
export const pushErrorText = (
  e: unknown,
): { key: string; params?: Record<string, string> } => {
  if (e instanceof PushFlowError) {
    return { key: FLOW_ERROR_KEYS[e.reason] };
  }
  if (e instanceof SignerMismatchError) {
    return { key: FLOW_ERROR_KEYS.account };
  }
  if (e instanceof UnsupportedGatewayError) {
    return { key: "push.error.unsupportedGateway" };
  }
  if (e instanceof NostrPushError) {
    return {
      key: "push.error.gateway",
      params: { status: String(e.status), code: safeCode(e.code) },
    };
  }
  return { key: "push.error.generic", params: { message: safeError(e) } };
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

const epochOf = (prefs: PushPrefs): number => prefs.epoch ?? 0;

/**
 * Saves `next` only if no disable happened since the operation started (same epoch) and,
 * unless `requireEnabled` is false, notifications are still on.
 */
const commit = (
  env: PushEnv,
  epoch: number,
  next: PushPrefs,
  requireEnabled = true,
): boolean => {
  const cur = loadPushPrefs(env.storage);
  if (epochOf(cur) !== epoch || (requireEnabled && !cur.enabled)) {
    return false;
  }
  savePushPrefs(env.storage, { ...next, epoch });
  return true;
};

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

/** Retires every current record of these accounts (any gateway). */
const retireAccounts = async (
  store: RecordStore,
  accounts: ReadonlySet<string>,
): Promise<void> => {
  for (const r of await store.listRecords()) {
    if (!r.retired && accounts.has(r.to)) {
      await store.putRecord({ ...r, retired: true });
    }
  }
};

/** Unsubscribes the browser unless a current record (another account) still uses it. */
const unsubscribeIfUnused = async (env: PushEnv): Promise<void> => {
  if ((await env.store.listRecords()).some((r) => !r.retired)) {
    return;
  }
  try {
    const pm = await env.pushManager();
    await (await pm.getSubscription())?.unsubscribe();
  } catch (e) {
    env.log?.("push: unsubscribe failed", safeError(e));
  }
};

/**
 * Retires every current record of `accounts`, bearer-deletes the retired records (failed
 * deletes are retried on every start) and drops an unused browser subscription. Returns
 * how many deletes are still pending.
 */
const dropAccounts = async (
  env: PushEnv,
  accounts: ReadonlySet<string>,
): Promise<number> => {
  await retireAccounts(env.store, accounts);
  let pending = 0;
  try {
    pending = await retryRetiredDeletes(env.store, env.fetch);
  } finally {
    await unsubscribeIfUnused(env);
  }
  return pending;
};

/**
 * `true` if the browser still holds `subscription` (same endpoint, same keys and, when
 * the browser reports it, the same VAPID key). Another tab's Disable may have removed it.
 */
const stillSubscribed = async (
  pm: PushManagerLike,
  subscription: PushSubscriptionJson,
  vapidPublicKey: string,
): Promise<boolean> => {
  const now = await pm.getSubscription();
  if (!now || now.endpoint !== subscription.endpoint) {
    return false;
  }
  let held: PushSubscriptionJson;
  try {
    held = subscriptionJson(now);
  } catch {
    return false; // no keys
  }
  const key = subscriptionVapidKey(now);
  return (
    held.keys.p256dh === subscription.keys.p256dh &&
    held.keys.auth === subscription.keys.auth &&
    (key === undefined || key === canonicalBase64url(vapidPublicKey))
  );
};

/**
 * Saves `settings` (the subscription the gateway now holds for `subscription`) in the
 * prefs. The user's categories win: when the gateway answered with another subscription
 * than `prefs.sub` (it already held the endpoint) they are PATCHed onto it rather than its
 * own adopted (DM included); the same for categories still pending, whatever the id. Categories the gateway may not hold (`settingsIncomplete`, or
 * that PATCH failed) are saved marked `categoriesPending` for Repair. If a disable happened
 * meanwhile, the registration is deleted again and `cancelled` is thrown.
 */
const adoptSubscription = async (
  env: PushEnv,
  client: PushClient,
  prefs: PushPrefs,
  account: string,
  subscription: PushSubscriptionJson,
  meta: GatewayMetadata,
  adopted: Settings,
  settingsIncomplete: boolean,
  requireEnabled = true,
): Promise<{ prefs: PushPrefs; settings: Settings }> => {
  const epoch = epochOf(prefs);
  const categories = prefs.categories
    ? advertisedOnly(prefs.categories, meta.preferences.categories)
    : undefined;
  let settings = adopted;
  let pending = false;
  if (categories && categoryChange(settings, categories)) {
    if (settingsIncomplete) {
      pending = true;
    } else if (
      prefs.categoriesPending ||
      (prefs.sub && settings.id !== prefs.sub)
    ) {
      try {
        settings = await client.modify(settings.id, (cur) =>
          categoryChange(cur, categories),
        );
      } catch (e) {
        env.log?.("push: categories left for Repair", safeError(e));
        pending = true;
      }
    }
  }
  const { attention: _done, categoriesPending: _was, ...rest } = prefs;
  const base: PushPrefs = {
    ...rest,
    gateway: client.origin,
    account,
    endpoint: subscription.endpoint,
    vapidPublicKey: meta.vapid_public_key,
  };
  const next: PushPrefs =
    pending && categories
      ? { ...base, sub: settings.id, categories, categoriesPending: true }
      : adoptSettings(base, settings);
  if (!commit(env, epoch, next, requireEnabled)) {
    // Disabled meanwhile: take the new registration down at once (bearer delete) and
    // drop the browser subscription unless another account still uses it.
    await dropAccounts(env, new Set([account]));
    throw new PushFlowError("cancelled");
  }
  return { prefs: next, settings };
};

/**
 * Create (or re-create) and adopt the result with `adoptSubscription`. Once the gateway
 * accepted the create, a failed follow-up (the SDK's `incomplete`) does not fail it: the
 * categories it could not set stay pending. The SDK's `create` retires
 * the account's older records at this gateway and deletes them (leftovers are retried by
 * `retryRetiredDeletes`).
 * Before sending, under the caller's lock: the client's account is re-checked (a bound
 * signer refuses another live account) and the browser must still hold `subscription`;
 * if not, nothing is created and `retry` asks for a new tap (no subscribe here: it may
 * need user activation). If a disable happened meanwhile, the new registration is deleted
 * again and nothing is saved.
 */
const createAndAdopt = async (
  env: PushEnv,
  client: PushClient,
  prefs: PushPrefs,
  account: string,
  subscription: PushSubscriptionJson,
  meta: GatewayMetadata,
  pm: PushManagerLike,
  requireEnabled = true,
): Promise<{ prefs: PushPrefs; result: CreateResult }> => {
  if ((await client.pubkey()) !== account) {
    throw new PushFlowError("account");
  }
  if (!(await stillSubscribed(pm, subscription, meta.vapid_public_key))) {
    throw new PushFlowError("retry");
  }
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
  // From here on the record is stored (its token is the only one that works): nothing below
  // fails the create.
  const { prefs: next, settings } = await adoptSubscription(
    env,
    client,
    prefs,
    account,
    subscription,
    meta,
    result.settings,
    result.incomplete.some((i) => i.stage === "settings"),
    requireEnabled,
  );
  return { prefs: next, result: { ...result, settings } };
};

/**
 * Move the current subscription to a new endpoint (`PUT /endpoint`, bearer). `404`,
 * `401 invalid_token` or `409 endpoint_exists` (`EndpointExistsError`: another
 * subscription already has the endpoint) → create (foreground only); the create gets the
 * gateway's subscription for the endpoint and retires the old record.
 */
const replaceOrCreate = async (
  env: PushEnv,
  client: PushClient,
  prefs: PushPrefs,
  account: string,
  subscription: PushSubscriptionJson,
  meta: GatewayMetadata,
  pm: PushManagerLike,
  canSign: boolean,
): Promise<UpkeepOutcome> => {
  try {
    await client.replaceEndpoint(prefs.sub as string, subscription, {
      vapidPublicKey: meta.vapid_public_key,
    });
  } catch (e) {
    if (
      e instanceof EndpointExistsError ||
      isPushError(e, 404) ||
      isPushError(e, 401, "invalid_token")
    ) {
      if (!canSign) {
        throw new NeedsSignerError();
      }
      await createAndAdopt(env, client, prefs, account, subscription, meta, pm);
      return "created";
    }
    throw e;
  }
  const { attention: _done, ...rest } = prefs;
  if (
    !commit(env, epochOf(prefs), {
      ...rest,
      endpoint: subscription.endpoint,
      vapidPublicKey: meta.vapid_public_key,
    })
  ) {
    throw new PushFlowError("cancelled");
  }
  return "replaced";
};

// ---------------------------------------------------------------------------
// Settings screen flows (foreground, after a user action)

/** A gateway confirmed with Load: metadata, account and push manager for Enable. */
export interface PreparedGateway {
  origin: string;
  account: string;
  client: PushClient;
  meta: GatewayMetadata;
  pushManager: PushManagerLike;
}

/** Gateway origin of a URL typed by hand, or `undefined` if it is not usable. */
export const gatewayOriginOf = (
  env: PushEnv,
  input: string,
): string | undefined => {
  try {
    return env.client(input.trim()).origin;
  } catch {
    return undefined;
  }
};

/**
 * Load: metadata, then the signer must be the logged-in account (before PushManager is
 * touched), then the Service Worker's push manager (so Enable does no network or waiting
 * before `subscribe`).
 */
export const prepareGateway = async (
  env: PushEnv,
  input: string,
  account: string,
): Promise<PreparedGateway> => {
  const plain = env.client(input.trim());
  // Bound to the confirmed account for everything Enable does later with it.
  const client = env.client(input.trim(), boundSigner(plain.signer, account));
  const meta = await client.metadata(true);
  if ((await client.pubkey()) !== account) {
    throw new PushFlowError("account");
  }
  const pushManager = await env.pushManager();
  return { origin: client.origin, account, client, meta, pushManager };
};

/** `true` if `prepared` still matches the URL field and the logged-in account. */
export const isPreparedFor = (
  env: PushEnv,
  prepared: PreparedGateway | undefined,
  input: string,
  account: string,
): prepared is PreparedGateway =>
  !!prepared &&
  !!account &&
  prepared.account === account &&
  gatewayOriginOf(env, input) === prepared.origin;

export interface EnableInput {
  /** The gateway confirmed with Load. */
  prepared: PreparedGateway | undefined;
  /** The URL field now (must still be the loaded gateway). */
  gatewayInput: string;
  /** The logged-in account (`lumiSetting.value.pubkey`) when Enable was tapped. */
  account: string;
  /** The logged-in account now (re-checked across every await; default: `account`). */
  currentAccount?: () => string;
  categories?: string[];
  requestPermission: () => Promise<string>;
}

/**
 * Enable on a user tap (GUIDE §4 order): permission → push subscription → create, with the
 * client, metadata and push manager prepared by Load (nothing fetched before `subscribe`).
 *
 * Bound to the moment of the tap: right before the push manager is touched and again under
 * the lock before create, the prefs epoch must be unchanged (no Disable since the tap), the
 * logged-in account must still be the prepared one and the live signer must still be that
 * account (the prepared client's signer is `boundSigner`, so create cannot sign for anyone
 * else). A browser subscription made for a refused Enable is dropped again, and a create
 * that lands after a Disable is deleted at the gateway before `cancelled` is thrown.
 */
export const enablePush = async (
  env: PushEnv,
  input: EnableInput,
): Promise<{ prefs: PushPrefs; settings: Settings }> => {
  const { prepared } = input;
  const sameAccount = (): boolean =>
    isPreparedFor(env, prepared, input.gatewayInput, input.account) &&
    (input.currentAccount?.() ?? input.account) === prepared.account;
  if (!sameAccount() || !prepared) {
    throw new PushFlowError("stale");
  }
  const epoch = epochOf(loadPushPrefs(env.storage));
  /** Throws unless the tap still stands: no Disable, same account, same live signer. */
  const stillValid = async (): Promise<void> => {
    if (epochOf(loadPushPrefs(env.storage)) !== epoch) {
      throw new PushFlowError("cancelled");
    }
    if (!sameAccount()) {
      throw new PushFlowError("stale");
    }
    await prepared.client.pubkey(); // boundSigner: "account" for another signer
    if (epochOf(loadPushPrefs(env.storage)) !== epoch) {
      throw new PushFlowError("cancelled");
    }
  };
  if ((await input.requestPermission()) !== "granted") {
    throw new PushFlowError("permission");
  }
  await stillValid();
  const { subscription } = await subscribeWithKey(
    prepared.pushManager,
    prepared.meta.vapid_public_key,
  );
  return lockOf(env)(async () => {
    try {
      await stillValid();
      const base: PushPrefs = {
        enabled: true,
        gateway: prepared.origin,
        account: input.account,
        epoch,
        ...(input.categories
          ? {
              categories: advertisedOnly(
                input.categories,
                prepared.meta.preferences.categories,
              ),
            }
          : {}),
      };
      const { prefs, result } = await createAndAdopt(
        env,
        prepared.client,
        base,
        input.account,
        subscription,
        prepared.meta,
        prepared.pushManager,
        false,
      );
      return { prefs, settings: result.settings };
    } catch (e) {
      if (e instanceof PushFlowError) {
        // Refused (or cancelled) after subscribe: no browser subscription left behind.
        await unsubscribeIfUnused(env);
      }
      throw e;
    }
  });
};

/**
 * Disable (also used to drop a registration of another account). Turned off locally at
 * once (`epoch + 1`: operations in flight will not commit), then under the lock: every
 * current record of the registered and the logged-in account is retired and deleted with
 * its bearer token (no signer; retried on every start), and the browser subscription is
 * dropped unless another account still uses it.
 */
export const disablePush = async (
  env: PushEnv,
  account?: string,
): Promise<{ pendingDeletes: number }> => {
  const prefs = loadPushPrefs(env.storage);
  savePushPrefs(env.storage, {
    enabled: false,
    ...(prefs.gateway ? { gateway: prefs.gateway } : {}),
    epoch: epochOf(prefs) + 1,
  });
  const accounts = new Set(
    [prefs.account, account].filter((a): a is string => !!a),
  );
  return lockOf(env)(async () => ({
    pendingDeletes: await dropAccounts(env, accounts),
  }));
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
export const readPushSettings = (
  env: PushEnv,
  account: string,
): Promise<Settings> =>
  lockOf(env)(async () => {
    const prefs = loadPushPrefs(env.storage);
    const client = currentClient(env, prefs, account);
    const settings = await client.read(prefs.sub as string);
    // Pending categories are the user's: kept until Repair (or an edit) puts them there.
    const next = prefs.categoriesPending
      ? prefs
      : adoptSettings(prefs, settings);
    if (!commit(env, epochOf(prefs), next)) {
      throw new PushFlowError("cancelled");
    }
    return settings;
  });

/** Changes only `categories`; the other preference members are kept. */
export const editCategories = (
  env: PushEnv,
  account: string,
  categories: string[],
): Promise<Settings> =>
  lockOf(env)(async () => {
    const prefs = loadPushPrefs(env.storage);
    const client = currentClient(env, prefs, account);
    const settings = await client.modify(prefs.sub as string, (cur) =>
      categoryChange(cur, categories),
    );
    const { categoriesPending: _done, ...rest } = prefs;
    if (!commit(env, epochOf(prefs), adoptSettings(rest, settings))) {
      throw new PushFlowError("cancelled");
    }
    return settings;
  });

export const sendTestPush = (env: PushEnv, account: string): Promise<void> =>
  lockOf(env)(async () => {
    const prefs = loadPushPrefs(env.storage);
    await currentClient(env, prefs, account).test(prefs.sub as string);
  });

// ---------------------------------------------------------------------------
// Start-up upkeep (C2) and its foreground repair

export type UpkeepOutcome =
  | "no-gateway"
  | "disabled"
  | "permission"
  | "account-mismatch"
  | "needs-attention"
  | "created"
  | "replaced"
  | "reconciled"
  | "deferred"
  | "error";

export interface UpkeepInput {
  /** The logged-in account (`lumiSetting.value.pubkey`, persisted; no signer involved). */
  currentPubkey: string;
}

export interface UpkeepResult {
  outcome: UpkeepOutcome;
  pendingDeletes?: number;
}

/**
 * Start-up upkeep: never prompts, never signs, never blocks the app. Only when enabled
 * locally, with permission granted and the logged-in account being the registered one, and
 * only with bearer calls on the stored record: refresh metadata, keep the browser
 * subscription on the gateway key, replace the endpoint if it or the key changed, renew,
 * and revive a `gone` endpoint. A step that needs the signer (create, NIP-98) marks the
 * prefs `attention: "repair"` for a foreground action in the settings. Retired deletes are
 * retried in every case.
 */
export const runStartupUpkeep = async (
  env: PushEnv,
  input: UpkeepInput,
): Promise<UpkeepResult> => {
  if (!loadPushPrefs(env.storage).gateway) {
    return { outcome: "no-gateway" };
  }
  return lockOf(env)(async () => {
    const prefs = loadPushPrefs(env.storage);
    let outcome: UpkeepOutcome;
    try {
      outcome = await upkeep(env, prefs, input.currentPubkey, false);
    } catch (e) {
      if (e instanceof NeedsSignerError) {
        commit(env, epochOf(prefs), {
          ...loadPushPrefs(env.storage),
          attention: "repair",
        });
        outcome = "needs-attention";
      } else if (e instanceof PushFlowError && e.reason === "cancelled") {
        outcome = "disabled";
      } else {
        env.log?.("push: start-up upkeep failed", safeError(e));
        outcome = "error";
      }
    }
    let pendingDeletes: number | undefined;
    try {
      pendingDeletes = await retryRetiredDeletes(env.store, env.fetch);
    } catch (e) {
      env.log?.("push: retired deletes failed", safeError(e));
    }
    return {
      outcome,
      ...(pendingDeletes !== undefined ? { pendingDeletes } : {}),
    };
  });
};

/** A client with the user's signer bound to the registered account (as for Enable). */
const signingClient = (
  env: PushEnv,
  gateway: string,
  account: string,
  currentAccount?: () => string,
): PushClient =>
  env.client(
    gateway,
    boundSigner(env.client(gateway).signer, account, currentAccount),
  );

/**
 * Puts the user's pending categories on the current subscription (foreground, NIP-98) and
 * clears the mark. A failure keeps the mark (and the categories) for the next Repair.
 */
const applyPendingCategories = async (
  env: PushEnv,
  account: string,
  currentAccount?: () => string,
): Promise<void> => {
  const prefs = loadPushPrefs(env.storage);
  const { categoriesPending, categories, sub, gateway } = prefs;
  if (
    !categoriesPending ||
    !prefs.enabled ||
    prefs.account !== account ||
    !categories ||
    !sub ||
    !gateway
  ) {
    return;
  }
  const client = signingClient(env, gateway, account, currentAccount);
  // Only what the gateway still advertises (it refuses unknown categories).
  const wanted = advertisedOnly(
    categories,
    (await client.metadata()).preferences.categories,
  );
  const settings = await client.modify(sub, (cur) =>
    categoryChange(cur, wanted),
  );
  const { categoriesPending: _done, ...rest } = prefs;
  if (!commit(env, epochOf(prefs), adoptSettings(rest, settings))) {
    throw new PushFlowError("cancelled");
  }
};

/**
 * The same upkeep in the foreground with the user's signer (settings "Repair"): may
 * re-create the subscription and sign NIP-98. Clears the attention mark on success, then
 * applies pending categories.
 */
export const repairPush = (
  env: PushEnv,
  account: string,
  /** The logged-in account now (`lumiSetting`), re-checked before every change. */
  currentAccount?: () => string,
): Promise<UpkeepOutcome> =>
  lockOf(env)(async () => {
    const prefs = loadPushPrefs(env.storage);
    if (!prefs.enabled) {
      throw new PushFlowError("not-enabled");
    }
    const outcome = await upkeep(env, prefs, account, true, currentAccount);
    const { attention: _done, ...rest } = loadPushPrefs(env.storage);
    commit(env, epochOf(prefs), rest);
    await applyPendingCategories(env, account, currentAccount);
    return outcome;
  });

const upkeep = async (
  env: PushEnv,
  prefs: PushPrefs,
  currentPubkey: string,
  canSign: boolean,
  currentAccount?: () => string,
): Promise<UpkeepOutcome> => {
  if (!prefs.enabled) {
    return "disabled";
  }
  if (env.permission() !== "granted") {
    return "permission";
  }
  const account = prefs.account;
  if (!account || currentPubkey !== account) {
    return "account-mismatch";
  }
  // Foreground: the user's signer bound to the registered account (as for Enable).
  const gateway = prefs.gateway as string;
  const client = canSign
    ? signingClient(env, gateway, account, currentAccount)
    : env.client(gateway, promptFreeSigner(account));
  /** The live signer (and logged-in account) must still be `account`. */
  const checkAccount = async () => {
    if ((await client.pubkey()) !== account) {
      throw new PushFlowError("account");
    }
  };
  await checkAccount();

  const meta = await client.metadata(true);
  const api = await client.api();
  await checkAccount(); // right before the push manager is touched
  const pm = await env.pushManager();
  let { subscription } = await subscribeWithKey(pm, meta.vapid_public_key);

  const rec = prefs.sub
    ? await env.store.getRecord(api, prefs.sub, account)
    : undefined;
  if (!rec || rec.retired) {
    if (!canSign) {
      throw new NeedsSignerError();
    }
    await createAndAdopt(env, client, prefs, account, subscription, meta, pm);
    return "created";
  }
  await retireOthers(env.store, api, account, rec.sub);

  // A record the Service Worker could not move (`endpointNeedsUpdate`) is repaired by
  // reconcile below: PUT /endpoint, and after an `endpoint_exists` for an unknown
  // subscription, a re-create carrying the record's last known preferences (`recreated`).
  if (
    !rec.endpointNeedsUpdate &&
    (subscription.endpoint !== prefs.endpoint ||
      meta.vapid_public_key !== prefs.vapidPublicKey)
  ) {
    return replaceOrCreate(
      env,
      client,
      prefs,
      account,
      subscription,
      meta,
      pm,
      canSign,
    );
  }

  const { failures, removed, repaired, recreated } = await client.reconcile({
    subscription,
    pubkey: account,
    vapidPublicKey: meta.vapid_public_key,
  });
  const recreate = recreated.find((r) => r.from === rec.sub);
  if (recreate) {
    // Another subscription held the endpoint; the SDK's re-create adopted it and retired
    // ours. Its preferences (applied, kept or none) give way to the user's categories.
    await adoptSubscription(
      env,
      client,
      prefs,
      account,
      subscription,
      meta,
      recreate.settings,
      false,
    );
    return "created";
  }
  let moved = false;
  if (repaired.includes(rec.sub)) {
    const { attention: _done, ...rest } = prefs;
    prefs = {
      ...rest,
      endpoint: subscription.endpoint,
      vapidPublicKey: meta.vapid_public_key,
    };
    if (!commit(env, epochOf(prefs), prefs)) {
      throw new PushFlowError("cancelled");
    }
    moved = true;
  }
  const failure = failures.find((f) => f.id === rec.sub);
  if (!failure && !removed.includes(rec.sub)) {
    return moved ? "replaced" : "reconciled";
  }
  // No failure but `removed`: another subscription holds the endpoint and ours was dropped.
  const e = failure?.error;
  if (
    e instanceof NeedsSignerError ||
    e instanceof PushFlowError ||
    e instanceof SignerMismatchError
  ) {
    // A re-create needed the signer (start-up), or it is another account now.
    throw e;
  }
  if (!failure || isPushError(e, 404) || isPushError(e, 401, "invalid_token")) {
    if (!canSign) {
      throw new NeedsSignerError();
    }
    await createAndAdopt(env, client, prefs, account, subscription, meta, pm);
    return "created";
  }
  if (isPushError(e, 409, "gone")) {
    // The push endpoint itself is dead: get a new one, then move the subscription.
    await checkAccount();
    await (await pm.getSubscription())?.unsubscribe();
    ({ subscription } = await subscribeWithKey(pm, meta.vapid_public_key));
    return replaceOrCreate(
      env,
      client,
      prefs,
      account,
      subscription,
      meta,
      pm,
      canSign,
    );
  }
  if (canSign && failure.stage === "repair") {
    // Repair's own re-create failed (refused signature, 403, 429, 5xx): show it and keep the
    // Repair mark rather than reporting success.
    throw e;
  }
  // Offline, 5xx, rate limits: try again on the next start.
  env.log?.("push: renew deferred", safeError(e));
  return "deferred";
};
