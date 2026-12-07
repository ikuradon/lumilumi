<script lang="ts">
  import { onMount } from "svelte";
  import { t as _ } from "@konemono/svelte5-i18n";
  import type { GatewayMetadata, Settings } from "@nostr-push/sdk";
  import SettingsCard from "#lib/components/SettingsElements/SettingsCard.svelte";
  import { lumiSetting } from "#lib/stores/globalRunes.svelte.ts";
  import {
    advertisedOnly,
    loadPushPrefs,
    publicCategories,
    PUSH_PREFS_CHANGED,
    PUSH_PREFS_KEY,
    toggleCategory,
    type PushPrefs,
  } from "#lib/push/prefs.ts";
  import {
    disablePush,
    editCategories,
    enablePush,
    isPreparedFor,
    prepareGateway,
    PushFlowError,
    pushErrorText,
    readPushSettings,
    repairPush,
    safeError,
    sendTestPush,
    type PreparedGateway,
    type PushEnv,
  } from "#lib/push/registration.ts";
  import { onLiveSignerChange, signerLiveFor } from "#lib/push/signerState.ts";

  let env: PushEnv | undefined = $state.raw();
  let ready = $state(false);
  let supported = $state(true);
  let busy = $state(false);
  let prefs: PushPrefs = $state({ enabled: false });
  let gatewayInput = $state("");
  /** Metadata of the enabled gateway (read without signing). */
  let enabledMeta: GatewayMetadata | undefined = $state.raw();
  /** The gateway confirmed with Load (for Enable); dropped when the URL changes. */
  let prepared: PreparedGateway | undefined = $state.raw();
  let settings: Settings | undefined = $state();
  let selected: string[] = $state([]);
  let dmConsentOpen = $state(false);
  let permission = $state("default");
  let error: { key: string; params?: Record<string, string> } | undefined =
    $state();
  let info: string | undefined = $state();

  let account = $derived(lumiSetting.value.pubkey);
  let otherAccount = $derived(
    prefs.enabled && !!prefs.account && prefs.account !== account,
  );
  let enabledHere = $derived(prefs.enabled && prefs.account === account);
  let preparedHere = $derived(
    !!env && isPreparedFor(env, prepared, gatewayInput, account),
  );
  let meta = $derived(
    enabledHere ? enabledMeta : preparedHere ? prepared?.meta : undefined,
  );
  let categories = $derived(
    meta ? publicCategories(meta.preferences.categories) : [],
  );
  let dmAdvertised = $derived(
    !!meta && meta.preferences.categories.includes("dm"),
  );

  const run = async (fn: () => Promise<void>) => {
    busy = true;
    error = undefined;
    info = undefined;
    try {
      await fn();
    } catch (e) {
      console.warn(`push settings: ${safeError(e)}`);
      error = pushErrorText(e);
    } finally {
      busy = false;
    }
  };

  const reloadPrefs = () => {
    prefs = loadPushPrefs(localStorage);
  };

  /** Forget the loaded gateway, its selection and a pending DM consent. */
  let loadGeneration = 0;
  const invalidate = () => {
    loadGeneration++; // a Load still running will not be used
    prepared = undefined;
    dmConsentOpen = false;
    selected = enabledHere ? selected : [];
  };

  onMount(() => {
    // Another signer (nostr-login switch): a new Load and a fresh DM consent are needed.
    const off = onLiveSignerChange(invalidate);
    // Start-up upkeep (or another tab) changed the prefs: show the current state.
    // Another tab enabled, edited or disabled push: show its state, not ours.
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea === localStorage && e.key === PUSH_PREFS_KEY) {
        refreshFromOtherTab();
      }
    };
    window.addEventListener(PUSH_PREFS_CHANGED, reloadPrefs);
    window.addEventListener("storage", onStorage);
    return () => {
      off();
      window.removeEventListener(PUSH_PREFS_CHANGED, reloadPrefs);
      window.removeEventListener("storage", onStorage);
    };
  });

  onMount(async () => {
    const browser = await import("#lib/push/browser.ts");
    supported = browser.pushSupported();
    if (!supported) {
      ready = true;
      return;
    }
    env = browser.pushEnv();
    reloadPrefs();
    gatewayInput = prefs.gateway ?? "";
    selected = prefs.categories ?? [];
    permission = Notification.permission;
    ready = true;
    await refreshRemote();
  });

  /** Metadata and (with a live signer) the gateway's settings of the enabled gateway. */
  const refreshRemote = async () => {
    if (!env || !enabledHere || !prefs.gateway) {
      return;
    }
    const gateway = prefs.gateway;
    const e = env;
    await run(async () => {
      enabledMeta = await e.client(gateway).metadata(true);
      // Sign the NIP-98 read only with a signer nostr-login already authenticated
      // (never a login prompt); otherwise the local copy is shown.
      if (await signerLiveFor(account)) {
        settings = await readPushSettings(e, account);
        reloadPrefs();
        selected = shownCategories(settings);
      }
    });
  };

  /** The prefs changed in another tab: drop what this page showed, then re-read. */
  const refreshFromOtherTab = () => {
    if (!env) {
      return;
    }
    reloadPrefs();
    invalidate();
    settings = undefined;
    enabledMeta = undefined;
    selected = prefs.categories ?? [];
    if (prefs.gateway) {
      gatewayInput = prefs.gateway;
    }
    permission = Notification.permission;
    if (!busy) {
      void refreshRemote();
    }
  };

  const loadGateway = () => {
    invalidate();
    const generation = loadGeneration;
    return run(async () => {
      await signerLiveFor(account); // wait for nostr-login (window.nostr) first
      const p = await prepareGateway(env as PushEnv, gatewayInput, account);
      if (generation !== loadGeneration) {
        throw new PushFlowError("stale"); // URL or signer changed meanwhile
      }
      gatewayInput = p.origin;
      prepared = p;
      const advertised = p.meta.preferences.categories;
      // DM is never preselected: it needs a fresh consent for this account.
      selected = (
        prefs.categories
          ? advertisedOnly(prefs.categories, advertised)
          : publicCategories(advertised)
      ).filter((c) => c !== "dm");
    });
  };

  /** The boxes: the user's pending categories while they may not be on the gateway. */
  const shownCategories = (s: Settings): string[] =>
    prefs.categoriesPending && prefs.categories
      ? [...prefs.categories]
      : [...s.preferences.categories];

  const applyCategories = (next: string[]) => {
    if (!enabledHere) {
      selected = next;
      return;
    }
    return run(async () => {
      await signerLiveFor(account);
      settings = await editCategories(env as PushEnv, account, next);
      selected = [...settings.preferences.categories];
      reloadPrefs();
    });
  };

  const onCategoryChange = (category: string, e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const on = input.checked;
    // The box follows `selected` (changed only once the gateway accepted the edit).
    input.checked = !on;
    if (category === "dm" && on) {
      dmConsentOpen = true;
      return;
    }
    applyCategories(toggleCategory(selected, category, on));
  };

  const agreeDm = () => {
    dmConsentOpen = false;
    applyCategories(toggleCategory(selected, "dm", true));
  };

  const enable = () =>
    run(async () => {
      const result = await enablePush(env as PushEnv, {
        prepared,
        gatewayInput,
        account,
        currentAccount: () => lumiSetting.value.pubkey,
        categories: selected,
        requestPermission: () => Notification.requestPermission(),
      });
      enabledMeta = prepared?.meta;
      prefs = result.prefs;
      settings = result.settings;
      selected = shownCategories(result.settings);
      permission = Notification.permission;
    });

  const disable = () =>
    run(async () => {
      try {
        await disablePush(env as PushEnv, account);
      } finally {
        reloadPrefs();
        settings = undefined;
        prepared = undefined;
        permission = Notification.permission;
      }
    });

  const repair = () =>
    run(async () => {
      await signerLiveFor(account);
      try {
        await repairPush(
          env as PushEnv,
          account,
          () => lumiSetting.value.pubkey,
        );
      } finally {
        reloadPrefs(); // also after a failure: the notice follows the stored marks
      }
      // Show what the gateway holds now (repair may have re-created the subscription).
      settings = await readPushSettings(env as PushEnv, account);
      reloadPrefs();
      selected = shownCategories(settings);
    });

  const test = () =>
    run(async () => {
      await sendTestPush(env as PushEnv, account);
      info = $_("push.testSent");
    });
</script>

<div class="flex flex-col gap-4 mb-32">
  <SettingsCard title={$_("push.title")} desc={$_("push.description")}>
    {#if !ready}
      <p>{$_("push.loading")}</p>
    {:else if !supported}
      <p>{$_("push.unsupported")}</p>
    {:else if !account}
      <p>{$_("push.loginRequired")}</p>
    {:else if otherAccount}
      <div class="flex flex-col gap-2">
        <p>{$_("push.otherAccount")}</p>
        <button
          class="h-8 px-2 w-fit rounded-md bg-magnum-600 font-medium text-magnum-100 hover:opacity-75 active:opacity-50 disabled:opacity-25"
          disabled={busy}
          onclick={disable}>{$_("push.removeOther")}</button
        >
      </div>
    {:else}
      <div class="flex flex-col gap-4">
        {#if enabledHere && permission !== "granted"}
          <p class="text-red-500">{$_("push.permissionNeeded")}</p>
        {/if}
        {#if enabledHere && (prefs.attention === "repair" || prefs.categoriesPending)}
          <div class="flex flex-col gap-2">
            {#if prefs.attention === "repair"}
              <p class="text-red-500">{$_("push.attention")}</p>
            {/if}
            {#if prefs.categoriesPending}
              <p class="text-red-500">{$_("push.categoriesPending")}</p>
            {/if}
            <button
              class="h-8 px-2 w-fit rounded-md bg-magnum-600 font-medium text-magnum-100 hover:opacity-75 active:opacity-50 disabled:opacity-25"
              disabled={busy}
              onclick={repair}>{$_("push.repair")}</button
            >
          </div>
        {/if}

        <!-- ゲートウェイ URL（手入力、オリジンに正規化） -->
        <div class="flex flex-col gap-1">
          <label for="push-gateway" class="font-bold"
            >{$_("push.gateway.label")}</label
          >
          <div class="flex gap-2 flex-wrap">
            <input
              id="push-gateway"
              type="url"
              class="h-8 flex-1 min-w-48 rounded-md px-2 border border-magnum-500 bg-transparent disabled:opacity-50"
              placeholder="https://push.example.com"
              bind:value={gatewayInput}
              oninput={invalidate}
              disabled={busy || prefs.enabled}
            />
            <button
              class="h-8 px-2 rounded-md border border-magnum-300 disabled:opacity-25"
              disabled={busy || prefs.enabled || !gatewayInput.trim()}
              onclick={loadGateway}>{$_("push.gateway.load")}</button
            >
          </div>
          {#if prefs.enabled}
            <p class="text-neutral-500 text-xs">{$_("push.gateway.locked")}</p>
          {/if}
          {#if meta}
            <p class="text-neutral-500 text-xs">
              {$_("push.gateway.name", { name: meta.name ?? meta.api })} /
              {$_("push.gateway.access", { access: meta.access })}
            </p>
          {/if}
        </div>

        {#if meta}
          <!-- 通知カテゴリ（ゲートウェイが対応しているもののみ） -->
          <fieldset class="flex flex-col gap-1" disabled={busy}>
            <legend class="font-bold">{$_("push.categories.label")}</legend>
            {#each categories as category (category)}
              <label class="flex gap-2 items-center">
                <input
                  type="checkbox"
                  class="rounded-checkbox"
                  checked={selected.includes(category)}
                  onchange={(e) => onCategoryChange(category, e)}
                />
                {$_(`push.categories.${category}`)}
              </label>
            {/each}
          </fieldset>

          {#if dmAdvertised}
            <!-- DM は全部か無しか（明示的な同意が必要） -->
            <label class="flex gap-2 items-center">
              <input
                type="checkbox"
                class="rounded-checkbox"
                checked={selected.includes("dm")}
                disabled={busy}
                onchange={(e) => onCategoryChange("dm", e)}
              />
              {$_("push.dm.label")}
            </label>
            {#if dmConsentOpen}
              <div
                class="flex flex-col gap-2 border rounded-md border-magnum-500/50 p-3"
                role="alertdialog"
                aria-labelledby="push-dm-consent"
              >
                <p id="push-dm-consent" class="font-bold">
                  {$_("push.dm.consentTitle")}
                </p>
                <ul class="list-disc pl-5 text-sm">
                  <li>{$_("push.dm.consent1")}</li>
                  <li>{$_("push.dm.consent2")}</li>
                  <li>{$_("push.dm.consent3")}</li>
                </ul>
                <div class="flex gap-2">
                  <button
                    class="h-8 px-2 rounded-md bg-magnum-600 font-medium text-magnum-100 hover:opacity-75 active:opacity-50"
                    onclick={agreeDm}>{$_("push.dm.agree")}</button
                  >
                  <button
                    class="h-8 px-2 rounded-md border border-magnum-300"
                    onclick={() => (dmConsentOpen = false)}
                    >{$_("push.dm.cancel")}</button
                  >
                </div>
              </div>
            {/if}
          {/if}

          <p class="text-neutral-500 text-xs">{$_("push.preview")}</p>
        {/if}

        {#if enabledHere}
          <p>{$_("push.enabled")}</p>
          {#if settings}
            <p>
              {$_("push.status.label")}: {$_(`push.status.${settings.status}`)}
            </p>
          {/if}
          <div class="flex gap-2 flex-wrap">
            <button
              class="h-8 px-2 rounded-md border border-magnum-300 disabled:opacity-25"
              disabled={busy}
              onclick={test}>{$_("push.test")}</button
            >
            <button
              class="h-8 px-2 rounded-md bg-magnum-600 font-medium text-magnum-100 hover:opacity-75 active:opacity-50 disabled:opacity-25"
              disabled={busy}
              onclick={disable}>{$_("push.disable")}</button
            >
          </div>
        {:else if preparedHere}
          <button
            class="h-8 px-2 w-fit rounded-md bg-magnum-600 font-medium text-magnum-100 hover:opacity-75 active:opacity-50 disabled:opacity-25"
            disabled={busy || dmConsentOpen}
            onclick={enable}>{$_("push.enable")}</button
          >
        {/if}
      </div>
    {/if}

    {#if error}
      <p class="mt-2 text-red-500">{$_(error.key, error.params)}</p>
    {/if}
    {#if info}
      <p class="mt-2">{info}</p>
    {/if}
  </SettingsCard>
</div>
