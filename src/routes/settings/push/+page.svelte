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
    toggleCategory,
    type PushPrefs,
  } from "#lib/push/prefs.ts";
  import {
    disablePush,
    editCategories,
    enablePush,
    pushErrorText,
    readPushSettings,
    sendTestPush,
    type PushEnv,
  } from "#lib/push/registration.ts";

  let env: PushEnv | undefined;
  let ready = $state(false);
  let supported = $state(true);
  let busy = $state(false);
  let prefs: PushPrefs = $state({ enabled: false });
  let gatewayInput = $state("");
  let meta: GatewayMetadata | undefined = $state();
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
      console.warn("push settings", e);
      error = pushErrorText(e);
    } finally {
      busy = false;
    }
  };

  const reloadPrefs = () => {
    prefs = loadPushPrefs(localStorage);
  };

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
    if (enabledHere && prefs.gateway) {
      const gateway = prefs.gateway;
      await run(async () => {
        const e = env as PushEnv;
        meta = await e.client(gateway).metadata(true);
        settings = await readPushSettings(e, account);
        selected = [...settings.preferences.categories];
        reloadPrefs();
      });
    }
  });

  const loadGateway = () =>
    run(async () => {
      const client = (env as PushEnv).client(gatewayInput.trim());
      meta = await client.metadata(true);
      gatewayInput = client.origin;
      const advertised = meta.preferences.categories;
      selected = prefs.categories
        ? advertisedOnly(prefs.categories, advertised)
        : publicCategories(advertised);
    });

  const applyCategories = (next: string[]) => {
    if (!enabledHere) {
      selected = next;
      return;
    }
    return run(async () => {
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
        gateway: gatewayInput,
        account,
        categories: meta
          ? advertisedOnly(selected, meta.preferences.categories)
          : selected,
        requestPermission: () => Notification.requestPermission(),
      });
      prefs = result.prefs;
      settings = result.settings;
      selected = [...result.settings.preferences.categories];
      permission = Notification.permission;
    });

  const disable = () =>
    run(async () => {
      await disablePush(env as PushEnv);
      reloadPrefs();
      settings = undefined;
      permission = Notification.permission;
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
        {:else if meta}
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
