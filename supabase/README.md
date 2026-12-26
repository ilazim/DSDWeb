# Supabase

The IndexedDB store works without a Supabase project. To enable hosted accounts and sync:

1. Create a project in the Supabase dashboard. Install the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started).
2. From the repository root, authenticate and apply the migration:

   ```sh
   supabase init
   supabase login
   supabase link --project-ref <project-ref>
   supabase db push
   ```

3. In Authentication, set the Site URL and the allowed callback URLs for your app. Enable email magic links and, if wanted, configure Google/GitHub with their OAuth credentials in the Supabase dashboard. Test redirect URLs on the actual deployment.
   When enabling sign-in in production, set the Site URL to `https://dsdweb.inteser.xyz/` and allow that
   exact URL as a redirect. Keep the existing `https://dsdweb-preview.lazim99.workers.dev/` allowlist entry
   for preview sign-in. The app uses the origin it is opened on for account callbacks.
4. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in the app's build environment (`apps/web/.env.local` for Vite locally). Use the project's browser anon key, never the service-role key. Configure the app to call the integration below before enabling account sync for users.

The hosted project is `rqfuruxwqrfryevxzghx`; `apps/web/.env.production` holds its URL and publishable key, which are public by design. Without `supabase link`, apply new migrations with a database URL:
`supabase db push --remote="postgresql://postgres:<password>@db.rqfuruxwqrfryevxzghx.supabase.co:5432/postgres?sslmode=require"`.

## Store integration

Import `openSyncStore`, `createSyncClient` and `createSupabaseRemote` from `@dsdweb/sync`:

```ts
const store = await openSyncStore();
const local = store.forScope();
const client = createSyncClient(import.meta.env); // undefined without both variables
// From the Account UI, use client.auth.signInWithOtp or client.auth.signInWithOAuth.
// Once Auth returns a session, use the signed-in user's scope:
const remote = createSupabaseRemote(client, session.user.id);
const account = store.forScope(session.user.id);
// Only after the user chooses to move the local library into this account:
await store.adoptLocal(session.user.id);
await store.sync(remote);
```

The UI owns account controls and the sync schedule. Call `sync` while signed in after edits, at reconnect, or on demand. If it fails, retry; unacknowledged edits stay queued. On sign-out, stop scheduling sync and return to the local scope. `put` replaces a row, `get`/`list` hide tombstones, and `remove` queues a soft delete. References such as `list_id` resolve within the current account; hide children of deleted parents. Rows use UUIDs. Pulls are paginated full scans, including tombstones.

### Conflict order

The server alone orders writes. Every insert and update gets a server `updated_at` (and, for deletes, the server's `deleted_at`) from a trigger; client timestamps are ignored, so a device with a wrong clock cannot win or lose a conflict. `apply_sync_row(owner, table, row, sync_base)` is a compare-and-swap: the write is accepted only if the stored version still equals `sync_base`, the server version the device last saw (`null` for a row it created). Otherwise the server returns its current row and the device adopts it, so the first write to reach the server wins. Offline queueing is unchanged: edits stay in the outbox with the base version they were made on, and a pull never overwrites a queued edit. The local `updated_at` only orders edits on that device. A device that edits a row another device changed meanwhile loses that edit; a delete is a write like any other. This replaces the old client-clock newest-wins rule, which is why the function signature gained an argument (the old three-argument version is dropped).

### Tombstone purge

Soft-deleted rows (`deleted_at`) are kept for 90 days (`public.sync_tombstone_retention()`, counted from the server's `deleted_at`). Every sync ends with `purge_sync_tombstones()`, a `security invoker` function that hard-deletes the signed-in owner's expired tombstones in all sync tables; there is no cron. Row-level security does the scoping: the `owner_rows` policy limits the owner and a restrictive `purge_expired_tombstones` policy limits `delete` to expired tombstones, so live rows and fresh tombstones cannot be deleted through the API, and one user cannot purge another's rows. To change the period, replace the retention function in a new migration.

A device that was offline longer than that cannot resurrect purged rows. Its edit to a row it had seen before is refused (`apply_sync_row` returns null when the row is gone or is an expired tombstone) and the device drops its copy; a completed pull also removes synced rows the server no longer has. A device whose copy was edited while offline therefore loses that edit if the row was deleted and purged elsewhere. Only rows a device created itself (no base version) are always accepted.

### Account deletion

`delete_account()` is a `security definer` function with no arguments. It acts only on `auth.uid()`, deletes that row from `auth.users`, and the foreign keys cascade to every sync table. Execute is granted to `authenticated` only. The account panel offers "Delete account and synced data" behind a typed confirmation; data on the device stays unless "Also clear data on this device" is ticked. Device keys are in a separate store and are cleared only by their own controls. The definer function needs the migration to be applied by a role that may delete from `auth.users` (the default `postgres` role on Supabase can).

### Sign-in email limits

Supabase's built-in mailer is for evaluation: it only sends to addresses of the organisation's team members and allows about 2 emails per hour. When mail is refused or rate limited, the sign-in form says so instead of showing a raw error. For real users, configure custom SMTP (Authentication → SMTP settings in the dashboard, or `[auth.smtp]` in `supabase/config.toml` for a self-hosted or CLI-managed stack) with any SMTP-capable mail service or your own server; no particular provider is required. After enabling it, set the email rate limit to a value that suits your users, make sure the sender domain has SPF/DKIM, and test a sign-in with an address outside your team. The app only needs the project to deliver the Auth magic-link/code email.

The sync schema is an explicit field allowlist, including nested channel entries. Encryption keys and key-store records belong outside this database and are never sent. CSV helpers cover the dsd-neo `-C` and `-G` columns represented in the sync schema; raw CLI options, key columns and other unmodeled metadata are dropped. Keep the original when you need a full-fidelity copy.

`createSupabaseAccount` wraps Auth behind the `AccountAdapter` interface, and `createSyncScheduler` runs sync under a `navigator.locks` lock. The web app shows the account dialog in the status bar.

Live RLS check (`packages/sync/src/rls.live.test.ts`) is skipped unless `SUPABASE_TEST_URL`, `SUPABASE_TEST_KEY`, `SUPABASE_TEST_EMAIL_A`, `SUPABASE_TEST_PASSWORD_A`, `SUPABASE_TEST_EMAIL_B` and `SUPABASE_TEST_PASSWORD_B` are set. Use a non-production project (or two dedicated confirmed users) with password sign-in enabled; the test writes and soft-deletes one `talkgroup_lists` row per user. It also covers server-assigned ordering, that neither user can purge or delete the other's data or account, and that anon cannot call `purge_sync_tombstones` or `delete_account`. A third confirmed user (`SUPABASE_TEST_EMAIL_C`, `SUPABASE_TEST_PASSWORD_C`) enables the deletion test; that user is destroyed by it.

The unit suite applies the migration to embedded PostgreSQL (PGlite) with a stub for Supabase Auth's `auth.uid()`. Hosted Auth, redirects and PostgREST are not exercised by that test.

## Remote access (internet mode)

The unified mailbox migration (`20261222000100_receiver_mailbox.sql`) and legacy invite claim-proof
change are separate rollouts. The mailbox migration preserves legacy claim RPCs but replaces
`remote_mint_relay` on the shared backend; the preview issuance switch controls only the web build.
Prepare the compatible web host and Android APK before applying the claim-proof migration, and
coordinate the host deployment with the API change. Verify the exact APK with fresh invites on the
updated backend before publishing it. Android 0.3.0 can still use valid saved legacy grants after
the migration, but its old four-argument RPC cannot claim a new legacy grant. Tell users to upgrade
before opening a new legacy invite. Turning off unified issuance does not roll back that database
policy. See the [preview rollout](../apps/web/DEPLOY.md#unified-invites-preview-rollout-and-rollback).

Migration `20261217000100_remote_access.sql` adds `remote_servers`, `remote_roles`, `remote_members` and `remote_invites` (all with row-level security, nothing granted to `anon`), the `remote_redeem_invite(invite_token, device_key)` and `remote_register_device(server, device_key)` functions, and two policies on `realtime.messages` for signaling. It uses plain SQL, RLS and RPC, with no Edge Functions.

- **Servers:** the owner creates, renames and deletes them (at most 10 each). `owner_id` is the caller; the host key cannot be changed, because invites pin it. A member reads only the public row (name, host key).
- **Roles:** seeded per server with the five built-in roles (a test compares them with `packages/remote/src/permissions.ts`); only the owner reads or edits them.
- **Members:** a member reads only their own row, the owner reads all. Nobody inserts rows: joining goes through `remote_redeem_invite`. The owner changes `role_id`; deleting the row is the revocation (the owner, or the member leaving). Guest rows carry `expires_at` and stop counting after it.
- **Invites:** only the SHA-256 of the token is stored. The owner creates (role, expiry up to 30 days, up to 100 uses, optional guest time), lists and deletes them; nobody edits `use_count`. `remote_redeem_invite` is `security definer`: it hashes the token, locks the row, checks expiry and use limit, and adds the caller. Unknown, expired and used-up invites fail alike; the owner cannot redeem their own invite; a device key is held by one member only.
- **Realtime:** topic `remote:<server id>`. The two policies on `realtime.messages` (select and insert, `broadcast` and `presence` only) pass for the server's owner and for members whose membership is in force, and for no other topic. Turn off "Allow public access" in the project's Realtime settings so that only private channels work.

The live RLS test covers these cases with the same two users, including joining the signaling channel. The migration is applied to the hosted project by the maintainer, not by a pull request.

### Membership and roles (migration `20261218000100_remote_members.sql`)

A second migration (the first is not edited) changes three things. Apply it with `supabase db push` after the first one.

- **Per-member signaling topics** `remote:<server id>:<user id>`. The policies on `realtime.messages` use the new `remote_topic_allowed`: the owner may use any member's topic of their server, a member only the topic with their own user id while their membership is in force. The old shared topic `remote:<server id>` is no longer allowed to anyone, so existing clients must update.
- **`remote_devices`** replaces `remote_members.device_keys`: one row per (server, account, key) with a `proof` (the device's signature, verified by the host, not by Postgres) and a `claim` (hex SHA-256 of the invite token, computed in the function). The owner reads all rows of the server, a member their own; nobody writes them directly. `remote_redeem_invite(invite_token, device_key, device_proof)` and `remote_register_device(server, device_key, device_proof)` take the proof; the old two-argument functions are dropped. A key may be claimed by several accounts; only a valid proof counts on the host. Existing keys are migrated with no proof and are not accepted until the member joins or registers the device again.
- **Roles**: the built-in role rows cannot be inserted, changed or deleted through the API (restrictive policies), custom roles are limited to 25 per server and a listener delay of 0 to 120 s, and `remote_roles.muted_talkgroups` is added.
- **Receiver allowlists**: `20261219000200_remote_receivers.sql` adds an optional `remote_roles.receivers` array for custom roles. Apply it before saving internet roles with receiver restrictions.

### Invite-only remote access (migration `20261219000300_remote_invite_access.sql`)

This migration added the private invite mailbox and removed recipient sign-in. Keep Realtime private for existing account members.

The browser opens the fragment link or accepts the same invite as a pasted key. It redeems the token for the invite's role and receiver, pins the host's public key, and remembers a browser-local credential for later reconnects. The database stores hashes of the invite token and device credential, public identity keys and bounded, short-lived WebRTC descriptions. Only the host can retrieve offers; a recipient can take only the answer to its own request. Both browsers prove possession of their private identity keys over the encrypted link. Radio decryption keys are never sent.

Invite expiry and use limits govern new redemptions; for newer invites, the earlier of invite expiry and any guest deadline also ends ongoing access. Revoking an invite revokes its invite-only devices. To revoke one device without invalidating other devices' access, use **Invite devices → Revoke**. Hosted sharing also works on the same LAN when both browsers can reach Supabase. Without it, use the [offline HTTPS bridge](../bridge/README.md#one-step-lan-invites). Direct internet connections use public STUN; TURN is optional for operators who [run their own coturn relay](../relay/README.md).

### Device-owned internet sharing (migration `20261219000400_remote_device_hosts.sql`)

For a preview rollout, link the intended Supabase project, check `supabase db push --dry-run`, confirm that all pending migrations (including `20261219000300_remote_invite_access.sql` and `20261219000400_remote_device_hosts.sql` if not already applied) belong there, then apply them before updating the site. The migration is additive: older clients still use their existing Auth, Realtime and mailbox endpoints. No Anonymous Sign-Ins, SMTP changes, Edge Functions, signing secrets or new Vite credentials are required for sharing. `VITE_SUPABASE_URL` and the publishable `VITE_SUPABASE_ANON_KEY` are sufficient. Pull requests do not apply migrations or deploy.

- **New receivers:** the browser saves a random 256-bit management credential in its own IndexedDB before registering. The database stores its domain-separated SHA-256 hash on a private row bound to one receiver ID. Only the matching credential can read or write that receiver's state, serve its mailbox or renew its presence lease. It is sent only in owner RPC request bodies over HTTPS, and never returned or included in a key, link, QR, sync scope or account. A public host key alone conveys no management rights and cannot reserve someone else's key. Both peers still prove their pinned identities in the handshake. Clearing browser site data (or switching origins/profiles) loses device-owned management access; there is no account recovery for it.
- **Existing receivers:** account ownership, invite hashes, device grants, member rows and private Realtime policies stay in place. While signed into the existing owner's account in the original host browser, select **Manage from this browser** before creating a new device-owned registration, to delegate invite management and mailbox access to that browser. This leaves the receiver ID and host key in place; invite-only devices can continue connecting after the host signs out. If a separate device-owned receiver was already registered, the owner can still select the legacy receiver while signed in. Old account-member links still use their original private Realtime channel and need that legacy account session on both ends. They can switch to newly issued device invites. Account deletion still cascades legacy account-owned receivers, including delegated ones. It does not affect device-owned receivers.
- **Quota and presence:** registration is limited to 120 new receivers per UTC hour and 5,000 device-owned receivers per project; retries for an existing credential do not spend a slot. These are shared preview budgets, not IP limits. Each device owner can retain 50 invites and 250 grant rows (including revoked/expired rows for replay protection); existing admission still limits each receiver to 50 active invite devices. Revoke an old invite to remove its grants and make room. The host's mailbox poll renews a 45-second presence lease at most once per 15 seconds. Only a current recipient credential can read that receiver's presence. The host still enforces saved device bans before answering and in the connection handshake. As before, invite identities are scoped to the invite; a fresh invite establishes a fresh identity. Watch quota usage during the preview; there is no automatic deletion of idle receivers or existing account rows.

The SQL suite uses PGlite to exercise the migrations and database permissions. The Playwright hosted-sharing check runs against the same migrated database through an intercepted anonymous RPC transport; it covers the two signed-out browsers and real WebRTC. To exercise real Supabase PostgREST on a **separate test project** with these migrations, set `DSDWEB_TEST_HOSTED=1`, `SUPABASE_TEST_URL` and `SUPABASE_TEST_KEY` (publishable key), and run `corepack pnpm test:e2e tests/e2e/remote-internet.live.spec.ts` in a heavy-job slot. The test removes its receiver with its own credential through a loopback-only Playwright build hook.

### Proof of possession for hosted invites (`20261226000100_invite_claim_proof.sql`)

For a new account-free grant, the recipient signs a claim for the pinned host, invite and saved mailbox credential. The receiver browser verifies the device signature and its local ban list before it authorizes the grant. Pending claims expire after 45 seconds, are scoped to the receiver, and do not reserve device keys or spend invite uses. The signed offer and authenticated WebRTC handshake still follow admission. In both hosted invite mailboxes, only the authorized receiver can post an answer and only the requesting credential can read it. Legacy signed-in account offers and answers are signed for the member's private topic and request; the host shows online status from authenticated sessions. Keep private Realtime authorization for that path.

Rollout order: apply the migration (after `20261222000100_receiver_mailbox.sql`) in the intended environment, then update the web host and browser clients together and release the compatible Android client. New claims require a host running the updated browser with sharing on. Existing invite links keep their format and previously saved grants keep their credentials and reconnect protocol, including on older Android versions. Older Android and cached web clients need an update to redeem a **new** grant; the old claim call only recovers an already-created grant. Legacy signed-in hosts and clients both need the updated web build to exchange offers. Keep the migration in place if rolling back the UI; an older host cannot verify new claims. Unified invite issuance remains separately gated.
