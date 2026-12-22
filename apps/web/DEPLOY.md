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

`VITE_DSDWEB_UNIFIED_INVITES=on` opts into the unified Share form. To include the internet route,
it needs the receiver mailbox migration and the same configured project used for hosted sharing.
Keep rollout gated on #116. Browser identities and saved receivers belong to the app origin; use
the same app origin when reconnecting across networks. An offline LAN can serve the app directly
from the bridge instead.

When enabling hosted sign-in, [configure the matching Supabase redirect URLs](../../supabase/README.md).
If you use the local receiver bridge, set its `-origin` to the site's exact HTTPS origin, for example
`https://dsdweb.inteser.xyz` (no trailing slash). Internet host registration, browser-local settings,
recordings, and WebUSB grants are scoped to the browser profile and site's origin.
