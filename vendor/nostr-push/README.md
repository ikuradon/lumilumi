# Vendored nostr-push packages

These tarballs are the unmodified `pnpm pack` output of three packages from
[ikuradon/nostr-push](https://github.com/ikuradon/nostr-push), commit `897fbb7`:

| File | Package |
| --- | --- |
| `nostr-push-protocol-0.1.0.tgz` | `packages/protocol` (`@nostr-push/protocol`) |
| `nostr-push-sw-0.1.0.tgz` | `packages/sw` (`@nostr-push/sw`) |
| `nostr-push-sdk-0.1.0.tgz` | `packages/sdk` (`@nostr-push/sdk`) |

The packages are not published to npm. `package.json` depends on them with
`file:vendor/nostr-push/<file>.tgz`, and `overrides` make the SDK's own
`@nostr-push/protocol` / `@nostr-push/sw` dependencies resolve to the same
tarballs, never to the public registry.

Do not edit the tarballs. To update them, rebuild from the source repository:

```sh
git clone https://github.com/ikuradon/nostr-push && cd nostr-push
git checkout <commit>
pnpm install --frozen-lockfile && pnpm -r build
for p in protocol sw sdk; do (cd packages/$p && pnpm pack --pack-destination <lumilumi>/vendor/nostr-push); done
```

Then reinstall them explicitly (`npm install file:vendor/nostr-push/...`) so
that the `integrity` values in `package-lock.json` are refreshed, and update
the commit above.
