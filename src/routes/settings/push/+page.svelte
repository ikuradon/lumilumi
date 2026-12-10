<script lang="ts">
  import { onMount } from "svelte";
  import { t as _ } from "@konemono/svelte5-i18n";
  import type {
    DmConsent,
    NostrPush,
    Outcome,
    PublicCategory,
    PushState,
  } from "@nostr-push/sdk/manager/core";
  import SettingsCard from "#lib/components/SettingsElements/SettingsCard.svelte";
  import { outcomeText, type OutcomeText } from "#lib/push/outcomeText.ts";
  import { shortNpub } from "#lib/push/tap.ts";
  import { loadPush } from "#lib/push/lazy.ts";
  import { pilotGateway } from "#lib/push/pilot.ts";

  let push: NostrPush | undefined = $state.raw();
  let s: PushState | undefined = $state.raw();
  let unsupported: "installRequired" | "unsupported" | undefined = $state();
  // The pilot build offers its gateway; the state's gateway replaces it once known.
  let gatewayInput = $state(pilotGateway);
  /** The DM statements are shown: the consent token made when they were. */
  let dmConsent: DmConsent | undefined = $state.raw();
  let dmConsentOpen = $derived(!!dmConsent);
  /** An operation of this page is running. */
  let running = $state(false);
  let error: OutcomeText | undefined = $state();
  let info: string | undefined = $state();

  let busy = $derived(running || !!s?.busy);
  let gateway = $derived(s?.gateway ?? null);
  /** The account is on, or the device gateway has registrations: it cannot be changed here. */
  let locked = $derived(
    !!s && (s.status === "on" || s.otherAccounts.length > 0),
  );
  /**
   * The device gateway's metadata is not loaded and no load runs (`lastOutcome` is not used:
   * any later success clears it). "Try again" reloads `deviceGateway`.
   */
  let unreachable = $derived(
    locked && !gateway && !!s && s.busy !== "loadGateway",
  );
  /**
   * The URL field takes a URL: not while the device gateway is in use, unless it did not load
   * and its origin is not known either (on, but no live registration left).
   */
  let fieldOpen = $derived(!locked || (unreachable && !s?.deviceGateway));
  /** On, but the settings are not known on this device yet ("Load settings" first). */
  let notLoaded = $derived(s?.status === "on" && s.desired === null);
  // While off with nothing chosen, enable() turns on every advertised category.
  let chosen = $derived(
    s?.desired?.categories ??
      (s?.status === "off" ? gateway?.categories : undefined) ??
      [],
  );
  let dmOn = $derived(s?.desired?.dm ?? false);
  /**
   * The gateway still sends DM, the choice is off: a DM registration taken over from the
   * pilot (consent is never taken over), or a turn-off of DM that failed. Every turn-off
   * passes through this state, so not while an operation runs. Only where the gateway may
   * offer DM: elsewhere it delivers none, and the next edit removes the stored DM.
   */
  let dmStillOn = $derived(
    gateway?.dmOffered !== false &&
      s?.applied?.dm === true &&
      s.desired?.dm === false &&
      !busy,
  );
  /** The field shows another gateway than the loaded one. */
  let edited = $derived(!!gateway && gatewayInput.trim() !== gateway.origin);

  // The statements were shown for an account and gateway: close them when either changes.
  let consentFor = "";
  $effect(() => {
    const key = `${s?.account ?? ""} ${gateway?.origin ?? ""}`;
    if (key !== consentFor) {
      consentFor = key;
      dmConsent = undefined;
    }
  });

  onMount(() => {
    let off = () => {};
    let unmounted = false;
    loadPush().then(async (p) => {
      if (unmounted) {
        return;
      }
      if (!p) {
        unsupported = (await import("#lib/push/manager.ts")).pushUnsupported();
        return;
      }
      push = p;
      let shownOrigin: string | undefined;
      off = p.subscribe((next) => {
        // The gateway loaded (also by the upkeep or a refresh): an error about it is stale.
        if (next.gateway && !s?.gateway && !running) {
          error = undefined;
        }
        // The field follows the loaded gateway (normalised origin, or moved by another tab),
        // or shows the device gateway that did not load.
        const origin = next.gateway?.origin ?? next.deviceGateway ?? undefined;
        if (origin && origin !== shownOrigin) {
          gatewayInput = origin;
        }
        shownOrigin = origin;
        s = next;
      });
    });
    return () => {
      unmounted = true;
      off();
    };
  });

  // Show what the gateway holds, only when the signer signs without any UI.
  let refreshed = false;
  $effect(() => {
    if (!refreshed && s?.status === "on" && s.signer === "silent") {
      refreshed = true;
      void push?.refresh({ interactive: false });
    }
  });

  const run = async (fn: (p: NostrPush) => Promise<Outcome<unknown>>) => {
    if (!push) {
      return undefined;
    }
    running = true;
    error = undefined;
    info = undefined;
    try {
      const out = await fn(push);
      if (!out.ok) {
        error = outcomeText(out);
      }
      return out;
    } catch (e) {
      console.warn(`push settings: ${e instanceof Error ? e.name : "Error"}`);
      error = { key: "push.error.generic", params: { message: "Error" } };
      return undefined;
    } finally {
      running = false;
    }
  };

  /** The URL was edited: forget the loaded gateway and a pending DM consent. */
  const onGatewayInput = () => {
    dmConsent = undefined;
    push?.clearGateway();
  };

  // The field follows the loaded gateway. While locked it is open only when the device
  // gateway's origin is not known (an account that is on was checked when it turned on).
  const loadGateway = () =>
    run((p) => p.setGateway(gatewayInput, { verifyAccount: !locked }));
  // "Try again" with the device gateway: its URL worked before and cannot be edited here, so
  // "not a gateway" (e.g. an error page during an outage) reads as "try later".
  const retryGateway = (origin: string) =>
    run(async (p) => {
      const out = await p.setGateway(origin);
      return !out.ok && out.detail === "notAGateway"
        ? { ...out, reason: "retryLater" as const }
        : out;
    });

  const onCategoryChange = (category: PublicCategory, e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const on = input.checked;
    // The box follows the state (changed once the manager stored the choice).
    input.checked = !on;
    const rest = chosen.filter((c) => c !== category);
    run((p) => p.setCategories(on ? [...rest, category] : rest));
  };

  const onDmChange = (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const on = input.checked;
    input.checked = !on;
    if (on) {
      dmConsent = push?.createDmConsent();
    } else {
      run((p) => p.setDm(false));
    }
  };

  const agreeDm = () => {
    const consent = dmConsent;
    dmConsent = undefined;
    if (consent) {
      run((p) => p.setDm(consent));
    }
  };

  const enable = () => run((p) => p.enable());
  const disable = (account?: string) =>
    run((p) => p.disable(account ? { account } : {}));
  const repair = () => run((p) => p.repair());
  const test = () =>
    run(async (p) => {
      const out = await p.sendTest();
      if (out.ok) {
        info = $_("push.testSent");
      }
      return out;
    });
</script>

<div class="flex flex-col gap-4 mb-32">
  <SettingsCard title={$_("push.title")} desc={$_("push.description")}>
    {#if unsupported === "unsupported" || s?.support === "unsupported"}
      <p>{$_("push.unsupported")}</p>
    {:else if unsupported === "installRequired" || s?.support === "installRequired"}
      <p>{$_("push.installRequired")}</p>
    {:else if !s || s.status === "loading"}
      <p>{$_("push.loading")}</p>
    {:else if s.status === "noAccount"}
      <p>{$_("push.loginRequired")}</p>
    {:else}
      <div class="flex flex-col gap-4">
        {#if s.status === "off" && s.otherAccounts.length > 0}
          <div class="flex flex-col gap-2">
            <p>{$_("push.otherAccount")}</p>
            {#each s.otherAccounts as other (other)}
              <button
                class="h-8 px-2 w-fit rounded-md border border-magnum-300 disabled:opacity-25"
                disabled={busy}
                onclick={() => disable(other)}
                >{$_("push.removeOther", { npub: shortNpub(other) })}</button
              >
            {/each}
          </div>
        {/if}
        {#if s.attention === "permission"}
          <p class="text-red-500">{$_("push.permissionNeeded")}</p>
        {:else if dmStillOn}
          <div class="flex flex-col gap-2">
            <p class="text-red-500">{$_("push.dm.stillOn")}</p>
            <div class="flex gap-2 flex-wrap">
              {#if gateway?.dmOffered}
                <button
                  class="h-8 px-2 w-fit rounded-md border border-magnum-300 disabled:opacity-25"
                  disabled={busy}
                  onclick={() => (dmConsent = push?.createDmConsent())}
                  >{$_("push.dm.keep")}</button
                >
              {/if}
              <button
                class="h-8 px-2 w-fit rounded-md border border-magnum-300 disabled:opacity-25"
                disabled={busy}
                onclick={repair}>{$_("push.dm.turnOff")}</button
              >
            </div>
          </div>
        {:else if s.attention === "repair" || s.attention === "pending"}
          <div class="flex flex-col gap-2">
            <p class="text-red-500">
              {$_(
                s.attention === "repair"
                  ? "push.attention"
                  : "push.categoriesPending",
              )}
            </p>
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
              oninput={onGatewayInput}
              disabled={busy || !fieldOpen}
            />
            {#if unreachable && s.deviceGateway}
              {@const origin = s.deviceGateway}
              <button
                class="h-8 px-2 rounded-md border border-magnum-300 disabled:opacity-25"
                disabled={busy}
                onclick={() => retryGateway(origin)}
                >{$_("push.gateway.retry")}</button
              >
            {:else}
              <button
                class="h-8 px-2 rounded-md border border-magnum-300 disabled:opacity-25"
                disabled={busy || !fieldOpen || !gatewayInput.trim()}
                onclick={loadGateway}>{$_("push.gateway.load")}</button
              >
            {/if}
          </div>
          {#if s.busy === "loadGateway"}
            <p class="text-neutral-500 text-xs">{$_("push.gateway.loading")}</p>
          {:else if unreachable}
            <p class="text-red-500 text-xs">
              {$_(
                s.deviceGateway
                  ? "push.gateway.unreachable"
                  : "push.gateway.unreachableEnter",
              )}
            </p>
          {:else if locked}
            <p class="text-neutral-500 text-xs">{$_("push.gateway.locked")}</p>
          {/if}
          {#if gateway}
            <p class="text-neutral-500 text-xs">
              {$_("push.gateway.name", { name: gateway.name ?? gateway.origin })} /
              {$_("push.gateway.access", { access: gateway.access })}
            </p>
          {/if}
        </div>

        {#if gateway}
          <!-- 通知カテゴリ（ゲートウェイが対応しているもののみ） -->
          {#if notLoaded}
            <div class="flex flex-col gap-2">
              <p>{$_("push.notLoaded")}</p>
              <button
                class="h-8 px-2 w-fit rounded-md border border-magnum-300 disabled:opacity-25"
                disabled={busy}
                onclick={() => run((p) => p.refresh())}
                >{$_("push.loadSettings")}</button
              >
            </div>
          {/if}
          <fieldset class="flex flex-col gap-1" disabled={busy || notLoaded}>
            <legend class="font-bold">{$_("push.categories.label")}</legend>
            {#each gateway.categories as category (category)}
              <label class="flex gap-2 items-center">
                <input
                  type="checkbox"
                  class="rounded-checkbox"
                  checked={chosen.includes(category)}
                  onchange={(e) => onCategoryChange(category, e)}
                />
                {$_(`push.categories.${category}`)}
              </label>
            {/each}
          </fieldset>

          {#if gateway.dmOffered}
            <!-- DM は全部か無しか（明示的な同意が必要） -->
            <label class="flex gap-2 items-center">
              <input
                type="checkbox"
                class="rounded-checkbox"
                checked={dmOn}
                disabled={busy || notLoaded}
                onchange={onDmChange}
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
                    onclick={() => (dmConsent = undefined)}
                    >{$_("push.dm.cancel")}</button
                  >
                </div>
              </div>
            {/if}
          {/if}

          <p class="text-neutral-500 text-xs">{$_("push.preview")}</p>
        {/if}

        {#if s.status === "on"}
          <p>{$_("push.enabled")}</p>
          {#if s.applied}
            <p>
              {$_("push.status.label")}: {$_(`push.status.${s.applied.status}`)}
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
              onclick={() => disable()}>{$_("push.disable")}</button
            >
          </div>
        {:else if gateway}
          <button
            class="h-8 px-2 w-fit rounded-md bg-magnum-600 font-medium text-magnum-100 hover:opacity-75 active:opacity-50 disabled:opacity-25"
            disabled={busy || dmConsentOpen || edited || s.signer === "pending"}
            onclick={enable}>{$_("push.enable")}</button
          >
          {#if s.signer === "pending"}
            <p class="text-neutral-500 text-xs">{$_("push.signerPending")}</p>
          {/if}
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
