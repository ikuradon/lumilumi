# Push pilot build

A separate build of lumilumi for the push notification pilot. It is deployed as its own
Worker on its own hostname, apart from lumilumi itself. `wrangler.jsonc` is not changed for it:
the Worker's name and route are given at deploy time.

## Build

```sh
npm ci
npm run build:pilot   # svelte-kit sync && vite build --mode pilot
```

The output is `.svelte-kit/cloudflare/` (worker `_worker.js` and the static assets), the same
directory `npm run build` writes. Do not use `npm run deploy` for the pilot: it runs the
normal build.

Always give the pilot Worker its own name when deploying (`wrangler deploy --name <pilot
worker>` or a config of its own): the name in `wrangler.jsonc` is lumilumi's, and a deploy
without an override replaces lumilumi itself with the pilot.

## What the pilot mode changes

| | normal build | pilot build |
|---|---|---|
| app name (manifest `name`, `short_name`) | lumilumi | lumilumi (push pilot) |
| document title | Lumilumi | Lumilumi (push pilot) |
| gateway URL offered in Settings → Push | none | https://push.yabu.me |
| CSP `connect-src` | unchanged | also names the pilot gateway's origin |
| `X-Robots-Tag` | per route | `noindex, nofollow` on every response (worker responses via `hooks.server.ts`, static assets via `_headers`) |
| `robots.txt` | `static/robots.txt` | `User-agent: *` / `Disallow: /` |

The CSP already allows `https:` in `connect-src`, so naming the gateway adds nothing for an
https gateway; it keeps the gateway allowed should `connect-src` be narrowed later, and it
lets a local test build reach an http gateway (below).

## Local test against a local gateway

`PUSH_PILOT_GATEWAY` replaces the pilot gateway, for a local test only:

```sh
PUSH_PILOT_GATEWAY=http://127.0.0.1:8788 npm run build:pilot
npx wrangler dev --port 8799   # local mode, no login needed
```

Such a build allows that http origin in its CSP. Never deploy it.

The settings page shows the DM option and its consent statements only when the gateway's
metadata offers DM; the pilot gateway does not read DMs, so they do not appear.
