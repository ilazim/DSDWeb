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

The UI owns account controls and the sync schedule. Call `sync` while signed in after edits, at reconnect, or on demand. If it fails, retry; unacknowledged edits stay queued. On sign-out, stop scheduling sync and return to the local scope. `put` replaces a row, `get`/`list` hide tombstones, and `remove` queues a soft delete. References such as `list_id` resolve within the current account; hide children of deleted parents. Rows use UUIDs and client UTC timestamps; the server atomically keeps the newest row and keeps its existing row on timestamp ties. Keep device clocks synchronized. Pulls are paginated full scans, including tombstones; do not purge tombstones while offline clients may still have older copies.

The sync schema is an explicit field allowlist, including nested channel entries. Encryption keys and key-store records belong outside this database and are never sent. CSV helpers cover the dsd-neo `-C` and `-G` columns represented in the sync schema; raw CLI options, key columns and other unmodeled metadata are dropped. Keep the original when you need a full-fidelity copy.

`createSupabaseAccount` wraps Auth behind the `AccountAdapter` interface, and `createSyncScheduler` runs sync under a `navigator.locks` lock. The web app shows the account dialog in the status bar.

Live RLS check (`packages/sync/src/rls.live.test.ts`) is skipped unless `SUPABASE_TEST_URL`, `SUPABASE_TEST_KEY`, `SUPABASE_TEST_EMAIL_A`, `SUPABASE_TEST_PASSWORD_A`, `SUPABASE_TEST_EMAIL_B` and `SUPABASE_TEST_PASSWORD_B` are set. Use a non-production project (or two dedicated confirmed users) with password sign-in enabled; the test writes and soft-deletes one `talkgroup_lists` row per user.

The unit suite applies the migration to embedded PostgreSQL (PGlite) with a stub for Supabase Auth's `auth.uid()`. Hosted Auth, redirects and PostgREST are not exercised by that test.
