import { withPwa } from "@vite-pwa/sveltekit";
import { defineConfig } from "vite";
import { svelteTesting } from "@testing-library/svelte/vite";
import { preprocessMeltUI, sequence } from "@melt-ui/pp";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import adapter from "@sveltejs/adapter-cloudflare";
import type { Adapter } from "@sveltejs/kit";
import { writeFileSync } from "node:fs";

// @melt-ui/pp が svelte.config.js を探す際の console.debug を抑制
const _originalDebug = console.debug;
console.debug = (...args: unknown[]) => {
  if (typeof args[0] === "string" && args[0].includes("no svelte config")) return;
  _originalDebug(...args);
};

/** The push pilot's gateway: `vite build --mode pilot` uses it unless PUSH_PILOT_GATEWAY says otherwise. */
const PILOT_GATEWAY = "https://push.yabu.me";

/**
 * The push pilot build (`vite build --mode pilot`, docs/push-pilot.md): a separate deployment
 * that is marked as the pilot, not indexed, and offers the pilot gateway. PUSH_PILOT_GATEWAY
 * replaces that gateway for a local test only (e.g. http://127.0.0.1:8788).
 */
const pilotGateway = (mode: string): string => {
  if (mode !== "pilot") {
    return "";
  }
  const url = process.env.PUSH_PILOT_GATEWAY || PILOT_GATEWAY;
  const parsed = new URL(url);
  const origin = parsed.origin;
  // The origin goes into the CSP as is: a plain host name or IP literal only.
  if (
    !/^https?:$/.test(parsed.protocol) ||
    !/^([a-z0-9.-]+|\[[0-9a-f:.]+\])$/i.test(parsed.hostname)
  ) {
    throw new Error(`PUSH_PILOT_GATEWAY is not an http(s) origin: ${url}`);
  }
  return origin;
};

/** The pilot is never indexed: robots.txt and an X-Robots-Tag on every static asset. */
const pilotAdapter = (base: Adapter): Adapter => ({
  ...base,
  async adapt(builder) {
    await base.adapt(builder);
    const dest = builder.getBuildDirectory("cloudflare");
    writeFileSync(`${dest}/robots.txt`, "User-agent: *\nDisallow: /\n");
    // Responses of the worker get the header in hooks.server.ts.
    writeFileSync(`${dest}/_headers`, "\n/*\n  X-Robots-Tag: noindex, nofollow\n", {
      flag: "a",
    });
  },
});

export default defineConfig(({ mode }) => {
  const gateway = pilotGateway(mode);
  const pilot = gateway !== "";
  return {
  define: {
    __PUSH_PILOT__: JSON.stringify(pilot),
    __PUSH_PILOT_GATEWAY__: JSON.stringify(gateway),
  },
  server: {
    host: true,
    headers: {
      "Content-Security-Policy":
        "worker-src 'self'; script-src 'self'; manifest-src *;",
    },
    watch: {
      usePolling: true,
    },
  },
  plugins: [
    svelteTesting(),
    ...withPwa(
      {
        adapter: pilot ? pilotAdapter(adapter()) : adapter(),
        preprocess: sequence([vitePreprocess(), preprocessMeltUI()]),
        serviceWorker: {
          register: false,
        },
        csrf: {
          trustedOrigins: ["*"],
        },
      },
      {
        strategies: "buildSW",
        injectRegister: "auto",
        registerType: "prompt",
        scope: "/",
        pwaAssets: {
          config: true,
        },
        manifest: {
          short_name: pilot ? "lumilumi (push pilot)" : "lumilumi",
          name: pilot ? "lumilumi (push pilot)" : "lumilumi",
          start_url: "/",
          scope: "/",
          display: "standalone",
          theme_color: "#e77700",
          share_target: {
            action: "/post",
            method: "POST",
            enctype: "multipart/form-data",
            params: {
              title: "title",
              text: "text",
              url: "url",
              files: [
                {
                  name: "media",
                  accept: ["image/*", "video/*", "audio/*"],
                },
              ],
            },
          },
          protocol_handlers: [
            {
              protocol: "web+nostr",
              url: "./%s",
            },
          ],
        },
        buildSW: {
          swSrc: "./src/service-worker.ts",
          globPatterns: [
            "client/**/*.{js,css,ico,png,svg,webp,webmanifest}",
            "client/offline.html",
          ],
          globIgnores: ["node_modules/**/*"],
          globStrict: false,
        },


        devOptions: {
          enabled: true,
          suppressWarnings: process.env.SUPPRESS_WARNING === "true",
          type: "module",
        },
        kit: {
          includeVersionFile: true,
        },
      }
    ),
  ],
};
});
