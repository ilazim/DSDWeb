// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

export async function openRemoteTestDatabase(beforeMigration?: string) {
  const db = new PGlite({ extensions: { pgcrypto } });
  try {
    // Stand-ins for Supabase's roles, auth.uid() and the private Realtime topic.
    await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth; create schema realtime;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable
        as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table realtime.messages (id uuid primary key default gen_random_uuid(), topic text, extension text);
      create function realtime.topic() returns text language sql stable
        as $$ select nullif(current_setting('realtime.topic', true), '') $$;
      alter table realtime.messages enable row level security;
      grant usage on schema auth, realtime to authenticated;
      grant select, insert on realtime.messages to authenticated;`);
    const migrations = new URL('../../../supabase/migrations/', import.meta.url);
    for (const name of readdirSync(migrations).filter((file) => file.endsWith('.sql')).sort()) {
      if (beforeMigration && name >= beforeMigration) break;
      await db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
