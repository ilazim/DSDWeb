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
