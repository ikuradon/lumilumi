<script lang="ts">
  import Link from "#lib/components/Elements/Link.svelte";
  import Settings from "#lib/components/SettingsElements/Settings.svelte";
  import Github from "./Github.svelte";
  import { t as _ } from "@konemono/svelte5-i18n";
</script>

<Settings />

<div class="flex justify-center mt-4">
  <a class="underline text-magnum-300" href="/settings/push"
    >{$_("push.settingsLink")}</a
  >
</div>

<div class="flex justify-center mt-2 mb-32">
  <Link href="https://github.com/TsukemonoGit/lumilumi"
    ><Github size={24} /></Link
  >
</div>
