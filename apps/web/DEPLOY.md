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

## Cloudflare Workers (current host)

After CI passes, `main` deploys `dist/` as static assets of the `dsdweb` Worker at
<https://dsdweb.inteser.xyz/>. The `remote-access` branch deploys to the separate
[preview site](https://dsdweb-preview.lazim99.workers.dev/). Both use `wrangler.jsonc` and have no
Worker script. The production custom domain is managed in Cloudflare.

Keep it free of Worker-only features (Functions, KV, bindings) so the site can move hosts unchanged.
Hosted sharing on the preview uses a Supabase project URL and browser publishable key; apply the
[remote-access migrations](../../supabase/README.md#remote-access-internet-mode) before publishing an updated build.
`VITE_DSDWEB_INTERNET=off` disables internet sharing; `VITE_DSDWEB_ACCOUNTS=off` independently disables
optional sign-in and sync. Without a hosted project, LAN invites and local features still work.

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
2. The deploy build reads the repository Actions variable `DSDWEB_PREVIEW_UNIFIED_INVITES` only
   on `remote-access`. Leave it unset or `off` until the migration is verified and the preview
   owner authorizes activation. Set it to exactly `on` under **Settings → Secrets and variables →
   Actions → Variables**. The workflow then uses `https://dsdweb-preview.lazim99.workers.dev/`
   for public invite links. Changing the variable alone does not deploy anything: use a fresh,
   reviewed push to `remote-access` and wait for the normal verify and deploy jobs. PR checks,
   routine test builds, `main` and the radio QA Worker do not use this switch.
3. To roll back issuance, set the variable to `off` (or remove it) and deploy the same compatible
   preview code through a fresh reviewed push. Leave the mailbox migration, project, and browser
   data in place so already-issued unified invites can still connect and be revoked. A build
   predating unified support will not redeem them. Keep internet sharing enabled for hosted access.

When enabling hosted sign-in, [configure the matching Supabase redirect URLs](../../supabase/README.md).
If you use the local receiver bridge, set its `-origin` to the site's exact HTTPS origin, for example
`https://dsdweb.inteser.xyz` (no trailing slash). Internet host registration, browser-local settings,
recordings, and WebUSB grants are scoped to the browser profile and site's origin.
