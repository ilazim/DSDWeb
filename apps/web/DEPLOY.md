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

1. Keep issuance off and follow the [migration-only checklist](#preview-migration-only-checklist).
2. The deploy build reads the repository Actions variable `DSDWEB_PREVIEW_UNIFIED_INVITES` only
   on `remote-access`. Leave it unset or `off` until the migration is verified and the preview
   owner authorizes activation. Set it to exactly `on` under **Settings → Secrets and variables →
   Actions → Variables**. The workflow then uses `https://dsdweb-preview.lazim99.workers.dev/`
   for public invite links. Changing the variable alone does not deploy anything: use a fresh,
   reviewed push to `remote-access` and wait for the normal verify and deploy jobs. PR checks,
   routine test builds, `main` and the radio QA Worker do not use this switch. Then run the
   [no-RF preview acceptance](#no-rf-preview-acceptance).
3. To roll back issuance, set the variable to `off` (or remove it) and deploy the same compatible
   preview code through a fresh reviewed push. Leave the mailbox migration, project, and browser
   data in place so already-issued unified invites can still connect and be revoked. A build
   predating unified support will not redeem them. Keep internet sharing enabled for hosted access.

#### Preview migration-only checklist

- Confirm the intended preview project reference matches the deployed bundle's Supabase origin
  and the preview build's `VITE_SUPABASE_URL`. The checked-in deploy configuration currently uses
  `https://rqfuruxwqrfryevxzghx.supabase.co` for hosted builds on both `remote-access` and `main`.
  If both deployed bundles still point there, this additive SQL step affects the shared project
  even though production issuance stays off. Get the database owner's approval for that scope.
  Use private operator credentials outside the repo and test logs.
- Record the deployed Worker revision, the migration list and a known-good legacy pairing or
  saved reconnect baseline in disposable profiles. PR #143 leaves the legacy endpoint in place.
  The earlier #116 checks used legacy issuance on `337de8e`. Keep that evidence and any pinned
  legacy runner separate: after activation the unified Share UI manages existing legacy access but
  no longer issues legacy links. For another legacy issuance run, use an authorized flag-off build.
- From a clean checkout with only the reviewed migrations, run `supabase migration list --linked`
  and `supabase db push --linked --dry-run`. Earlier remote-access and relay migrations must
  already be applied. The only pending change should be `20261222000100_receiver_mailbox.sql`,
  or none if it is already installed. Stop if any other migration is pending, especially #142's
  `20261226000100_invite_claim_proof.sql`: it changes new legacy claims for older Android APKs.
  If the mailbox is pending, the authorized operator runs `supabase db push --linked`, then
  repeats the migration list and dry run to verify that specific version is applied with nothing pending.
- With the Worker still on the previous revision or an issuer-off build, verify the new RPC through
  PostgREST using the browser publishable key, never a service key. POST the following body to
  `/rest/v1/rpc/remote_receiver_open_attempt` with `apikey` and `Content-Type: application/json`.
  Expect HTTP `200` and JSON `null`. A `404` or `PGRST202` means the API does not see the function;
  `401` or `403` means the key or grants need checking. This probe creates no receiver or offer.

  ```json
  {"receiver":"00000000-0000-0000-0000-000000000000","host_key":"","invite_token":"","credential":"","use_relay":false}
  ```

- Repeat the same legacy saved-reconnect baseline; in a disposable context confirm a fresh legacy
  claim still works with the current APK, then revoke the test grant. Confirm unified issuance is
  still off. Record the migration version and sanitized results before authorizing the switch.

#### No-RF preview acceptance

After authorized activation, use a dedicated LAN pairing-only bridge. Download the `site` artifact
from the same verified push run that deployed the preview. Run the current bridge with
`-lan-listen`, `-lan-cert`, `-lan-key`, and `-lan-app` pointing at those extracted static files.
Set `-origin https://dsdweb-preview.lazim99.workers.dev`
and `-lan-app-origin` to the exact bridge HTTPS origin. Use an address reachable from the test machine
and a certificate trusted by Chrome. No decoder input, SDR, microphone or TURN approval is required.

Set these environment variables in the invoking shell (keep the bridge host token private):

| Variable | Value |
| --- | --- |
| `DSDWEB_PREVIEW_TEST_MODE` | `preview` |
| `DSDWEB_PREVIEW_RPC_ORIGIN` | Exact HTTPS Supabase origin confirmed above |
| `DSDWEB_PREVIEW_BRIDGE_URL` | Exact HTTPS LAN bridge origin |
| `DSDWEB_PREVIEW_BRIDGE_TOKEN` | Host token printed by that bridge process |

Under the Windows heavy-job lease, run `corepack pnpm exec playwright test --config playwright.preview.config.ts`.
The browser target is fixed to the preview Worker; the fixture permits hosted RPCs only to the
confirmed project. It uses fresh contexts, one disposable receiver, and a single Operator key
minted by the authenticated Owner phone. It verifies LAN admission, host-side Operator refusal,
same-device saved reconnect through hosted direct and back to LAN without another use, the same
key in a separate cold bridge browser, and revocation through both routes. The saved hosted leg
blocks only the client's LAN signaling request. The offline context blocks non-bridge HTTP and
checks that the direct pair uses no ICE servers. This is same-machine preview signaling evidence;
it does not measure WAN paths, physical network isolation, media, relay playback, or SDR controls.

The run is headless and bounded, with no traces, screenshots, or video. It removes the disposable
receiver using that registration's own browser credential and verifies removal. If the runner is
interrupted or cleanup fails, have the preview operator reconcile only the named `e2e-unified-…`
registration before rerunning. Stop the dedicated bridge and clear the shell variables afterward.

To rehearse without reaching preview or a Supabase project, use `DSDWEB_PREVIEW_TEST_MODE=isolated`,
point `DSDWEB_PREVIEW_LOCAL_URL` and `DSDWEB_PREVIEW_BRIDGE_URL` at two `https://127.0.0.1` ports,
and serve the same non-test-hook Vite build on both. In that build set `VITE_DSDWEB_INTERNET=on`,
`VITE_DSDWEB_UNIFIED_INVITES=on`, `VITE_DSDWEB_PUBLIC_APP_URL` to the local site URL,
`VITE_SUPABASE_URL=https://dsdweb-rpc.test`, and `VITE_SUPABASE_ANON_KEY=sb_publishable_local_e2e`.
The fixture intercepts only that test API with migrated local PostgreSQL. If using a disposable
loopback test certificate, set `DSDWEB_PREVIEW_LOCAL_CERT` to its PEM file to trust only its public key
for this isolated run.

When enabling hosted sign-in, [configure the matching Supabase redirect URLs](../../supabase/README.md).
If you use the local receiver bridge, set its `-origin` to the site's exact HTTPS origin, for example
`https://dsdweb.inteser.xyz` (no trailing slash). Internet host registration, browser-local settings,
recordings, and WebUSB grants are scoped to the browser profile and site's origin.
