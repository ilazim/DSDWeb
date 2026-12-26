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

1. Keep issuance off and follow the [shared database mailbox checklist](#shared-database-mailbox-checklist).
2. In a separate activation review, change `DSDWEB_PREVIEW_UNIFIED_INVITES: 'off'` to `'on'` in the
   **Build the site for deploy** step of `.github/workflows/ci.yml`. On a `remote-access` push, the
   step checks the existing configured project's mailbox RPC before building with unified issuance
   and `https://dsdweb-preview.lazim99.workers.dev/` as the public entry URL. It uses the checked-in
   public browser configuration; no new Actions setting or database credential is needed. `main`,
   radio QA, PR checks and routine test builds keep their existing behavior. After the preview
   deploy, run the [no-RF preview acceptance](#no-rf-preview-acceptance).
3. For issuance rollback, set the workflow switch back to `'off'` in a reviewed preview push.
   Keep a unified-capable build, the same project, mailbox SQL and saved browser data so existing
   v2 grants can still connect and be revoked. Keep internet sharing on. This switch does not roll
   back database functions or undo the Android legacy API transition.

#### Shared database mailbox checklist

- Confirm the reviewed linked project matches both deployed app graphs and the checked-in
  `VITE_SUPABASE_URL`. The owner has authorized the shared project for this rollout. This is a
  shared schema change: `20261222000100_receiver_mailbox.sql` also replaces `remote_mint_relay`,
  which the legacy web and APK routes can use. Record the deployed revisions and migration list.
  Keep existing rows, relay settings and live assets intact. Use private operator credentials
  outside the repo and test logs.
- If capturing a legacy baseline, create fresh scoped test access before activation; do not reuse
  previous test receipts or registrations. Activating the unified Share form keeps legacy access
  management and redemption but replaces legacy **issuance** on preview. Keep #116 legacy runs
  separate; this rollout is not WAN or relay playback acceptance.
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

- Before #142, verify a fresh four-argument legacy claim and saved reconnect in disposable
  profiles while legacy issuance is available; revoke the new test grant. Record the version
  and sanitized results before turning on unified issuance. The mailbox migration preserves the
  four-argument path. Unified web and native v2 acceptance can proceed independently of #142.

#### Separate #142 Android and API transition

- Keep `20261226000100_invite_claim_proof.sql` out of the mailbox-only push. The staged native
  build that uses five-argument legacy claim proof cannot make a fresh legacy claim until that
  RPC and a compatible host are deployed. Use fresh v2 invites for the native unified check;
  do not downgrade the native claim request.
- For the later #142 window, coordinate the compatible host build and signed Android upgrade
  first, and tell testers which clients are active. The production web legacy host also uses the
  shared API; if its old code must still issue and serve fresh legacy claims, defer the cutoff
  until that compatibility is resolved. Once #142 is applied, Android 0.3.0's four-argument RPC
  can still retry an existing grant with its saved credential but cannot claim a new legacy
  invite. Upgrade before accepting a new legacy invite. Use new fixture receivers and invites
  to verify the five-argument claim and v2 behavior after that transition.
- Treat #142 rollback as a separate reviewed DB/API decision. Turning off preview issuance or
  deploying an older preview artifact does not restore four-argument fresh claims. If the
  coordinated host and APK are not ready, leave #142 unapplied and keep the mailbox rollout.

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
| `DSDWEB_PREVIEW_RPC_ORIGIN` | Shared HTTPS Supabase origin confirmed above (must match the checked-in preview configuration) |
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

The run is headless and bounded, with no traces, screenshots, or video. It revokes its fresh test
invites, removes the disposable receiver using its own host credential, verifies absence, and closes
all browsers. If interrupted before cleanup, record the `e2e-unified-…` run name and stop the
dedicated bridge. Test invites expire within one hour. Clear the shell variables afterward.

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
