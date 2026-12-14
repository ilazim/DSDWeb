// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, test } from 'vitest';
import { syncTables } from '@dsdweb/shared';

test('PostgreSQL migration enforces owner isolation, LWW and tombstones', async () => {
  const db = new PGlite();
  try {
    const owner = '70ff0c67-aa49-4df3-a257-7ecc878ed082';
    const other = '70ff0c67-aa49-4df3-a257-7ecc878ed083';
    await db.exec(`create role anon; create role authenticated; create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable
        as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated;
      insert into auth.users values ('${owner}'), ('${other}');`);
    const migrations = new URL('../../../supabase/migrations/', import.meta.url);
    for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    const policies = await db.query<{ tablename: string }>(`select tablename from pg_policies where schemaname='public'`);
    expect(policies.rows.map(row => row.tablename).sort()).toEqual([...syncTables].sort());
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${owner}';`);
    const row = { id: crypto.randomUUID(), name: 'Recent', updated_at: '2026-12-14T12:00:00.123Z', deleted_at: null };
    const apply = async (data: Record<string, unknown>, table = 'talkgroup_lists', account = owner) =>
      (await db.query<{ row: typeof row }>('select public.apply_sync_row($1, $2, $3) as row', [account, table, data])).rows[0].row;
    expect((await apply(row)).name).toBe('Recent');
    expect((await apply({ ...row, name: 'Stale', updated_at: '2026-12-14T11:00:00Z' })).name).toBe('Recent');
    expect((await apply({ ...row, name: 'Tie' })).name).toBe('Recent');
    const deleted = await apply({ ...row, updated_at: '2026-12-14T13:00:00.456Z', deleted_at: '2026-12-14T13:00:00.456Z' });
    expect(Date.parse(deleted.deleted_at!)).toBe(Date.parse('2026-12-14T13:00:00.456Z'));
    const updated = await db.query<{ updated_at: Date }>('update public.talkgroup_lists set name = $1 returning updated_at', ['Local SQL']);
    expect(updated.rows[0].updated_at.getTime()).toBeGreaterThan(Date.parse(deleted.deleted_at!));
    await expect(db.exec('delete from public.talkgroup_lists')).rejects.toThrow(/permission denied/i);
    await db.exec(`set request.jwt.claim.sub = '${other}';`);
    expect((await db.query('select * from public.talkgroup_lists')).rows).toEqual([]);
    await expect(apply(row)).rejects.toThrow(/does not match/);
    await expect(db.query('insert into public.talkgroup_lists (owner_id,id,name) values ($1,$2,$3)', [owner, row.id, 'No'])).rejects.toThrow(/row-level security/i);
    const settings = { id: crypto.randomUUID(), updated_at: '2026-12-15T12:00:00Z', deleted_at: null, volume: 1, muted: false, polarity_inverted: false };
    const stored = await apply({ ...settings, theme: 'amber' }, 'settings', other) as unknown as { theme: string };
    expect(stored.theme).toBe('amber');
    await expect(apply({ ...settings, theme: 'neon', updated_at: '2026-12-15T13:00:00Z' }, 'settings', other)).rejects.toThrow(/settings_theme_check/);
  } finally { await db.close(); }
}, 15000);
