# Deploying the web app

The app is static files: `corepack pnpm build:engine` then `corepack pnpm build` write `apps/web/dist/`.
Any host works if it sends these headers on every response, because the decoder needs
`SharedArrayBuffer` (cross-origin isolation):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

`public/_headers` carries them into `dist/` for hosts that read that file (Cloudflare, Netlify).
On other servers, set them in the server configuration. Serve `.wasm` as `application/wasm`,
serve generated guide indexes at `/docs/` and its child directories, and return HTTP 404 for
missing paths. The app and its invite links enter through `/`.

To test a receiver without a desktop browser tab, see the separate [headless receiver prerelease guide](../../docs/guide/HEADLESS_RECEIVER.md). The x64 package build includes a LAN web client and pairing bridge. Its Linux systemd or Windows signed-in startup is separate from static web hosting and Docker. Hosted signaling requires [explicit receiver provisioning](../../server/lan/provision-hosted.md); LAN sharing does not need it.

## Docker

The `Dockerfile` in the repository root builds the decoder and the site, then serves them with Caddy
on port 3000 (set `PORT` to change it) with the headers above. It clones `main` with its submodules
instead of using the files in the build folder, because many build systems pass no `.git` folder. To
build a fork or another branch, change the clone line. With 2 CPUs and 2 GB of memory a build takes
about 10 minutes.

## Cloudflare Workers (current host)

After CI passes, `main` deploys `dist/` as static assets of the `dsdweb` Worker at
<https://dsdweb.inteser.xyz/>. The `remote-access` branch deploys to the separate
[preview site](https://dsdweb-preview.lazim99.workers.dev/). Both use `wrangler.jsonc` and have no
Worker script. The production custom domain is managed in Cloudflare. Use CI to publish both sites;
pull requests build and test without deploying or accessing deploy secrets.

The build renders the public guides from the repository Markdown into `dist/docs/`. The production
job sets `DSDWEB_PUBLIC_INDEXING=on` to generate its sitemap; other builds emit `X-Robots-Tag: noindex`
in `_headers`. On hosts that do not read `_headers`, apply the same indexing policy in the server's
response configuration. Keep the production sitemap confined to public canonical URLs.

Keep it free of Worker-only features (Functions, KV, bindings) so the site can move hosts unchanged.
Production and preview build with `VITE_DSDWEB_INTERNET=on`. Internet sharing uses the public
Supabase project URL and browser publishable key in `.env.production`; its backend needs the
[remote-access migrations](../../supabase/README.md#remote-access-internet-mode). Radio data flows
over direct WebRTC with STUN; networks that require a relay may not connect.

The `DSDWEB_ACCOUNTS` repository variable controls optional sign-in and sync independently. Production
requires `on`, while preview defaults to enabled unless the variable is `off`. For a local-only build,
set `VITE_DSDWEB_INTERNET=off` and `VITE_DSDWEB_ACCOUNTS=off`, and omit `.env.production` from the build
inputs. LAN invites and local features do not need hosted configuration.

`VITE_DSDWEB_UNIFIED_INVITES=on` opts into issuing invites from the unified Share form. Existing
hosted receiver invites still work when the issuer is off, as long as internet sharing is enabled
and the configured project has the receiver mailbox migration.
To issue hosted or dual-route invites, set `VITE_DSDWEB_PUBLIC_APP_URL` at build time to the
public HTTPS entry URL for the web app, with no query or fragment. It must serve the app for the
same configured signaling project. Use this setting for the bridge-served build too: its hosted
links and QR codes open the public app, while LAN-only links open the bridge app.
A client with no internet must already have the web app available or open the bridge-served app
and paste the same invite key. Saved device identity and access are scoped to the browser profile
and app origin; the bridge app and the hosted app use separate identities.

### Unified invites: rollout and rollback

1. Use the authorized shared project and verify the migration ledger before enabling issuance.
   Keep `20261219000100_dark_themes.sql`; the mailbox requires `20261219000700_remote_relay.sql`
   before `20261222000100_receiver_mailbox.sql`. The mailbox replaces a shared legacy relay
   function even though the production browser remains direct-only. The reviewed #142 migration
   follows the mailbox and changes fresh legacy claims immediately when applied. Coordinate it
   with the compatible web host and Android 0.5.0 build. Existing saved legacy grants keep their
   credentials, and v2 does not use the legacy claims API. Rebuild the APK from the same approved
   source used for live verification before publishing.
2. Keep `DSDWEB_PRODUCTION_UNIFIED_INVITES: 'off'` in `.github/workflows/ci.yml` until live shared
   backend acceptance for the web flow and the exact Android 0.5.0 candidate is approved. A
   separate reviewed change may set it to `'on'`. Only a `main` deploy build uses that switch.
   It requires HTTP `200` with JSON `null` from the no-write mailbox probe using the existing
   browser publishable key, then builds links for `https://dsdweb.inteser.xyz/`. Production
   internet sharing stays on and the account setting remains independent of issuance.
3. To roll back issuance, restore `'off'` and deploy a unified-compatible build. Keep the same
   project, mailbox migration and browser data to preserve redemption and revocation of issued
   invites. This switch does not roll back any database API change.

When enabling hosted sign-in, [configure the matching Supabase redirect URLs](../../supabase/README.md).
If you use the local receiver bridge, set its `-origin` to the site's exact HTTPS origin, for example
`https://dsdweb.inteser.xyz` (no trailing slash). The [HTTPS bridge](../../bridge/README.md#one-step-lan-invites)
can serve the app and pair receivers offline. Internet host registration, browser-local settings,
recordings, and WebUSB grants are scoped to the browser profile and site's origin.
