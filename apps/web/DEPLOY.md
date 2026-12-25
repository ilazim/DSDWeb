# Deploying the web app

The app is static files: `corepack pnpm build:engine` then `corepack pnpm build` write `apps/web/dist/`.
Any host works if it sends these headers on every response, because the decoder needs
`SharedArrayBuffer` (cross-origin isolation):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

`public/_headers` carries them into `dist/` for hosts that read that file (Cloudflare, Netlify).
On other servers, set them in the server configuration. Serve `.wasm` as `application/wasm`
and fall back to `index.html` for unknown paths.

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
and the configured project has the receiver mailbox migration. Treat #116 as separate routed/off-site
acceptance evidence; the isolated checks below do not mark it passed.
To issue hosted or dual-route invites, set `VITE_DSDWEB_PUBLIC_APP_URL` at build time to the
public HTTPS entry URL for the web app, with no query or fragment. It must serve the app for the
same configured signaling project. Use this setting for the bridge-served build too: its hosted
links and QR codes open the public app, while LAN-only links open the bridge app.
A client with no internet must already have the web app available or open the bridge-served app
and paste the same invite key. Saved device identity and access are scoped to the browser profile
and app origin; the bridge app and the hosted app use separate identities.

### Unified invites: preview rollout and rollback

1. In an authorized preview maintenance window, confirm that `supabase migration list` and
   `supabase db push --dry-run` refer to the intended preview project and show only the reviewed
   `20261222000100_receiver_mailbox.sql` pending for this rollout. Stop if an unexpected migration
   is pending. Apply only the reviewed mailbox migration after that check. Leave the separate
   legacy claim-proof migration out of this rollout.
2. In the reviewed preview enablement change, pass `VITE_DSDWEB_UNIFIED_INVITES=on` and set
   `VITE_DSDWEB_PUBLIC_APP_URL` to the preview app's HTTPS entry URL in the `Build the site for
   deploy` step for `remote-access` only. Keep the main build unchanged. After preview deployment,
   verify one public link, LAN/hosted reconnect, revocation, and the phone Owner flow.
3. To roll back issuance, turn off `VITE_DSDWEB_UNIFIED_INVITES` and rebuild the same compatible
   preview code. Leave the mailbox migration, project, and browser data in place so already-issued
   unified invites can still connect and be revoked. A build predating unified support will not
   redeem them. `VITE_DSDWEB_INTERNET=off` also disables existing hosted access and is not this rollback.

When enabling hosted sign-in, [configure the matching Supabase redirect URLs](../../supabase/README.md).
If you use the local receiver bridge, set its `-origin` to the site's exact HTTPS origin, for example
`https://dsdweb.inteser.xyz` (no trailing slash). The [HTTPS bridge](../../bridge/README.md#one-step-lan-invites)
can serve the app and pair receivers offline. Internet host registration, browser-local settings,
recordings, and WebUSB grants are scoped to the browser profile and site's origin.
