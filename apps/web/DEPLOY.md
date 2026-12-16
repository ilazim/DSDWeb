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

`wrangler.jsonc` deploys `dist/` as static assets of the Worker `dsdweb`, with no Worker script,
to https://dsdweb.lazim99.workers.dev. From `apps/web`, with `CLOUDFLARE_API_TOKEN` (template
"Edit Cloudflare Workers") and `CLOUDFLARE_ACCOUNT_ID` set:

```
npx wrangler deploy
```

Keep it free of Worker-only features (Functions, KV, bindings) so the site can move hosts unchanged.
Hosted sharing on the preview uses a Supabase project URL and browser publishable key; apply the
[remote-access migrations](../../supabase/README.md#remote-access-internet-mode) before publishing an updated build.
`VITE_DSDWEB_INTERNET=off` disables internet sharing; `VITE_DSDWEB_ACCOUNTS=off` independently disables
optional sign-in and sync. Without a hosted project, LAN invites and local features still work.
After the deployment URL changes, update the bridge's `-origin` flag and, if optional account sign-in
is enabled, the Supabase Auth site URL and redirect URLs. Host registration is scoped to the browser and site origin.
