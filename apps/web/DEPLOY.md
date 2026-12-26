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

Production and the existing `remote-access` Worker use the same Supabase project. The receiver
mailbox migration also replaces the legacy `remote_mint_relay` function. Applying it there affects
both sites, so use a separate, long-lived Supabase project or an approved persistent branch with its
own API origin and database. Use versioned migrations only, without importing production accounts,
receivers, grants, auth material, or relay configuration. Do not connect the pilot to automatic
Supabase promotion into the shared project.

1. Keep issuance off and follow the [migration-only checklist](#preview-migration-only-checklist).
2. The repository maintainer sets these **Actions variables** for the pilot. They are read only in
   the deploy build for a push to `preview/unified-invites-pilot`:

   | Variable | Value |
   | --- | --- |
   | `DSDWEB_PREVIEW_SUPABASE_URL` | Isolated project's canonical `https://<project-ref>.supabase.co` origin (no trailing slash) |
   | `DSDWEB_PREVIEW_SUPABASE_PUBLISHABLE_KEY` | Same project's `sb_publishable_…` browser key |
   | `DSDWEB_PREVIEW_UNIFIED_INVITES` | Unset or `off` until explicit activation; then `on` |

   Vite embeds the URL and browser key in the static assets, including the downloadable `site`
   artifact. Keep DB passwords, management tokens, secret/service-role keys and relay credentials out
   of CI and browser configuration. Cloudflare runtime variables cannot alter a built site's backend.
   The build rejects missing, malformed or shared settings, checks the isolated mailbox RPC, and
   checks the bundle for the configured pair and absence of the shared project reference.
3. After the database check and explicit approval, use a fresh reviewed push to the pilot branch.
   Normal CI verifies the commit and deploys its artifact to the separate `dsdweb-unified-preview`
   Worker at `https://dsdweb-unified-preview.lazim99.workers.dev/`. Confirm this URL and that the
   existing CI Cloudflare credential may deploy that Worker before the first push. The pilot is
   signed-out and uses this URL for public links. Neither `main`, `remote-access`, radio QA, PR
   builds nor ordinary tests consume these settings. If rehearsing the cutover, first deploy with
   issuance off and check the deployed asset graph against the approved pilot origin. Then enable
   issuance in a fresh reviewed pilot push and run the [no-RF preview acceptance](#no-rf-preview-acceptance).
4. For issuance rollback, set the switch to `off` (or remove it) and deploy a compatible build to
   the **same pilot Worker with the same isolated project**. Keep the mailbox migration and saved
   browser data so already-issued unified grants can still connect and be revoked. Removing the
   pilot backend settings blocks deployment; pointing the app at another project does not preserve
   the pilot's grants.

#### Preview migration-only checklist

- The database owner identifies an authorized isolated project, confirms that its reference is
  different from **both** deployed shared-site bundles, and holds its migration access. Use a
  clean checkout of the reviewed pilot revision, run `supabase init` if needed and link only that
  isolated target with `supabase link --project-ref <isolated-project-ref>`. Verify the linked
  target before running `supabase migration list --linked` and `supabase db push --linked --dry-run`.
- On a fresh project, the dry run should list the checked-in migrations in order through
  `20261222000100_receiver_mailbox.sql`. On a prepared project, it should show only the reviewed
  missing suffix of those migrations. Stop on drift, an unapproved version, or the presence of
  #142's `20261226000100_invite_claim_proof.sql`. The owner applies the reviewed set with
  `supabase db push --linked`, then repeats the list and dry run. Registry history and the API
  check below are both required. Leave TURN approvals/configuration empty for direct acceptance.
- Before configuring or activating the Worker, verify the new RPC through PostgREST using the
  isolated browser publishable key. POST the following body to
  `/rest/v1/rpc/remote_receiver_open_attempt` with `apikey` and `Content-Type: application/json`.
  Expect HTTP `200` and JSON `null`. A `404` or `PGRST202` means the API does not see the function;
  `401` or `403` means the key or grants need checking. This probe creates no receiver or offer.

  ```json
  {"receiver":"00000000-0000-0000-0000-000000000000","host_key":"","invite_token":"","credential":"","use_relay":false}
  ```

- Record the migration revision and sanitized probe result before authorizing the switch.

#### Legacy and Android compatibility

The original preview and production keep their project, app origins, receiver registrations,
accounts and saved grants. Earlier #116 runs can still use the legacy preview. The pilot has no
copy of those rows. Start with a disposable browser receiver, register it on the pilot and issue
new pilot grants. Host credentials are scoped to the backend and host key; browser profiles and
app origins also scope the local identity and saved access. Switching the existing preview in
place would interrupt those links and account access even with issuance off.

The published Android 0.3.0 APK is compiled for the original backend and understands legacy
invites. It cannot join pilot hosted invites through a link, and changing a web build does not
retarget it. A canary APK needs a rebuild with the existing `-PdsdwebInternetUrl` and
`-PdsdwebInternetPublishableKey` overrides, native v2 recipient support and a newly issued pilot
invite. Native builds that require #142's five-argument legacy claim proof cannot make fresh
**legacy** claims on this pilot's migration set. Verify the older four-argument claim with an
issuer-off web build or a matching legacy APK build. Keep #142 separate from the unified rollout.
The pilot remains signed out. A later account rollout would need its own Auth redirect, private
Realtime and mail configuration, and an explicit plan for existing account data.

#### No-RF preview acceptance

After authorized activation, use a dedicated LAN pairing-only bridge. Download the `site` artifact
from the same verified push run that deployed the preview. Run the current bridge with
`-lan-listen`, `-lan-cert`, `-lan-key`, and `-lan-app` pointing at those extracted static files.
Set `-origin https://dsdweb-unified-preview.lazim99.workers.dev`
and `-lan-app-origin` to the exact bridge HTTPS origin. Use an address reachable from the test machine
and a certificate trusted by Chrome. No decoder input, SDR, microphone or TURN approval is required.

Set these environment variables in the invoking shell (keep the bridge host token private):

| Variable | Value |
| --- | --- |
| `DSDWEB_PREVIEW_TEST_MODE` | `preview` |
| `DSDWEB_PREVIEW_RPC_ORIGIN` | Exact isolated Supabase origin confirmed above |
| `DSDWEB_PREVIEW_BRIDGE_URL` | Exact HTTPS LAN bridge origin |
| `DSDWEB_PREVIEW_BRIDGE_TOKEN` | Host token printed by that bridge process |

Under the Windows heavy-job lease, run `corepack pnpm exec playwright test --config playwright.preview.config.ts`.
The browser target is fixed to the pilot Worker; the fixture permits hosted RPCs only to the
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
