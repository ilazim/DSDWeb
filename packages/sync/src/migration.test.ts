// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { expect, test } from 'vitest';
import { syncTables } from '@dsdweb/shared';

const owner = '70ff0c67-aa49-4df3-a257-7ecc878ed082';
const other = '70ff0c67-aa49-4df3-a257-7ecc878ed083';
type Row = { id: string; name: string; updated_at: string; deleted_at: string | null };

async function setup() {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable
      as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    insert into auth.users values ('${owner}'), ('${other}');`);
  const migrations = new URL('../../../supabase/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const as = (user: string | null) => db.exec(user
    ? `set role authenticated; set request.jwt.claim.sub = '${user}';`
    : `set role authenticated; set request.jwt.claim.sub = '';`);
  const apply = async (data: Partial<Row> & { id: string }, base: string | null = null, table = 'talkgroup_lists', account = owner) =>
    (await db.query<{ row: Row | null }>('select public.apply_sync_row($1, $2, $3, $4) as row',
      [account, table, { name: 'x', updated_at: '2000-01-01T00:00:00Z', deleted_at: null, ...data }, base])).rows[0].row;
  // Age a tombstone as the database owner, bypassing triggers, to stand in for the passage of time.
  const age = async (id: string, days: number) => {
    await db.exec(`reset role; set session_replication_role = replica;
      update public.talkgroup_lists set deleted_at = now() - interval '${days} days',
        updated_at = now() - interval '${days} days' where id = '${id}';
      set session_replication_role = origin;`);
  };
  const count = async (table = 'talkgroup_lists') =>
    Number((await db.query<{ n: string }>(`select count(*) as n from public.${table}`)).rows[0].n);
  return { db, as, apply, age, count };
}

test('migrations enforce owner isolation and the sync function guards', async () => {
  const { db, as, apply } = await setup();
  try {
    const policies = await db.query<{ tablename: string }>(
      `select tablename from pg_policies where schemaname='public' and policyname = 'owner_rows'`);
    expect(policies.rows.map(row => row.tablename).sort()).toEqual([...syncTables].sort());
    await as(owner);
    const id = crypto.randomUUID();
    expect((await apply({ id, name: 'Recent' }))?.name).toBe('Recent');
    await db.exec('delete from public.talkgroup_lists');
    expect(await db.query('select 1 from public.talkgroup_lists where id = $1', [id]).then(r => r.rows.length)).toBe(1);
    await as(other);
    expect((await db.query('select * from public.talkgroup_lists')).rows).toEqual([]);
    await expect(apply({ id }, null, 'talkgroup_lists', owner)).rejects.toThrow(/does not match/);
    await expect(db.query('insert into public.talkgroup_lists (owner_id,id,name) values ($1,$2,$3)', [owner, id, 'No'])).rejects.toThrow(/row-level security/i);
    const settings = { id: crypto.randomUUID(), volume: 1, muted: false, polarity_inverted: false };
    expect(((await apply({ ...settings, theme: 'amber' } as never, null, 'settings', other)) as unknown as { theme: string }).theme).toBe('amber');
    await expect(apply({ ...settings, theme: 'neon' } as never, null, 'settings', other)).rejects.toThrow(/settings_theme_check/);
    await db.exec(`set role anon`);
    await expect(db.query('select public.apply_sync_row($1, $2, $3)', [owner, 'talkgroup_lists', {}])).rejects.toThrow(/permission denied/i);
  } finally { await db.close(); }
}, 20000);

test('the server assigns the ordering timestamp, whatever the device clock says', async () => {
  const { db, as, apply } = await setup();
  try {
    await as(owner);
    const id = crypto.randomUUID();
    const before = Date.now();
    const first = (await apply({ id, name: 'Ahead', updated_at: '2999-01-01T00:00:00Z' }))!;
    expect(Date.parse(first.updated_at)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(first.updated_at)).toBeLessThan(Date.now() + 1000);
    // A write with a stale base loses, even with a far-future device clock.
    const stale = await apply({ id, name: 'Future clock, stale base', updated_at: '2999-01-01T00:00:00Z' }, '2000-01-01T00:00:00Z');
    expect(stale?.name).toBe('Ahead');
    expect(stale?.updated_at).toBe(first.updated_at);
    // A write with the current base wins, even with a device clock far in the past.
    const next = (await apply({ id, name: 'Past clock, current base', updated_at: '1970-01-01T00:00:00Z' }, first.updated_at))!;
    expect(next.name).toBe('Past clock, current base');
    expect(Date.parse(next.updated_at)).toBeGreaterThan(Date.parse(first.updated_at));
    expect(Date.parse(next.updated_at)).toBeLessThan(Date.now() + 1000);
    // Creating a row that already exists never overwrites it.
    expect((await apply({ id, name: 'Duplicate create' }, null))?.name).toBe('Past clock, current base');
    // Deletion time is the server's too, and a stale edit cannot revive a tombstone.
    const gone = (await apply({ id, deleted_at: '2999-01-01T00:00:00Z', updated_at: '2999-01-01T00:00:00Z' }, next.updated_at))!;
    expect(gone.deleted_at).toBe(gone.updated_at);
    expect(Date.parse(gone.deleted_at!)).toBeLessThan(Date.now() + 1000);
    expect((await apply({ id, name: 'Revive', deleted_at: null }, next.updated_at))?.deleted_at).toBe(gone.deleted_at);
    // Direct table writes are stamped as well.
    const direct = await db.query<{ updated_at: Date }>(
      `update public.talkgroup_lists set name = 'SQL', updated_at = '2999-01-01' where id = $1 returning updated_at`, [id]);
    expect(direct.rows[0].updated_at.getTime()).toBeGreaterThan(Date.parse(gone.updated_at));
    expect(direct.rows[0].updated_at.getTime()).toBeLessThan(Date.now() + 1000);
    // Another account cannot order or overwrite this row: its own writes touch only its own rows.
    await as(other);
    const mine = (await apply({ id, name: 'Other account same id' }, null, 'talkgroup_lists', other))!;
    expect(mine.name).toBe('Other account same id');
    await as(owner);
    expect((await db.query<{ name: string }>('select name from public.talkgroup_lists where id = $1', [id])).rows[0].name).toBe('SQL');
  } finally { await db.close(); }
}, 20000);

test('tombstones are purged after 90 days, only by their owner, and cannot be resurrected', async () => {
  const { db, as, apply, age, count } = await setup();
  try {
    await as(owner);
    const [old, recent, live, resurrect] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const id of [old, recent, live, resurrect]) {
      const row = (await apply({ id, name: id }))!;
      if (id !== live) await apply({ id, deleted_at: row.updated_at }, row.updated_at);
    }
    await as(other);
    const theirs = crypto.randomUUID();
    const theirRow = (await apply({ id: theirs, name: 'theirs' }, null, 'talkgroup_lists', other))!;
    await apply({ id: theirs, deleted_at: theirRow.updated_at }, theirRow.updated_at, 'talkgroup_lists', other);
    await age(old, 91); await age(resurrect, 91); await age(recent, 89); await age(theirs, 400);

    // Nothing is purged before the owner asks; user A cannot purge user B's rows.
    await as(owner);
    const stale = (await db.query<{ updated_at: Date }>('select updated_at from public.talkgroup_lists where id = $1', [resurrect])).rows[0];
    expect(await count()).toBe(4);
    expect((await db.query<{ n: number }>('select public.purge_sync_tombstones() as n')).rows[0].n).toBe(2);
    expect((await db.query<{ id: string }>('select id from public.talkgroup_lists order by id')).rows.map(r => r.id).sort())
      .toEqual([recent, live].sort());
    await as(other);
    expect(await count()).toBe(1);

    // A device that last saw an expired or purged row cannot bring it back.
    await as(owner);
    expect(await apply({ id: old, name: 'Back from the dead' }, stale.updated_at.toISOString())).toBeNull();
    expect(await apply({ id: resurrect, name: 'Back' }, stale.updated_at.toISOString())).toBeNull();
    expect(await count()).toBe(2);
    // Fresh tombstones and live rows are kept and still take edits with the right base.
    const kept = (await db.query<{ updated_at: Date }>('select updated_at from public.talkgroup_lists where id = $1', [live])).rows[0];
    expect((await apply({ id: live, name: 'Edited' }, kept.updated_at.toISOString()))?.name).toBe('Edited');

    // Direct deletes are limited to expired tombstones: live and recent rows survive them.
    await db.exec('delete from public.talkgroup_lists');
    expect(await count()).toBe(2);
    // An expired tombstone that is still present (not yet purged) cannot be revived either.
    await age(recent, 120);
    await as(owner);
    expect(await apply({ id: recent, name: 'Revive' }, '2000-01-01T00:00:00Z')).toBeNull();
    await db.exec('delete from public.talkgroup_lists');
    expect(await count()).toBe(1);

    // Anonymous users and signed-out sessions cannot purge.
    await as(null);
    await expect(db.query('select public.purge_sync_tombstones()')).rejects.toThrow(/Not signed in/);
    await db.exec('set role anon');
    await expect(db.query('select public.purge_sync_tombstones()')).rejects.toThrow(/permission denied/i);
    // User B's tombstone was still there for B to purge.
    await as(other);
    expect((await db.query<{ n: number }>('select public.purge_sync_tombstones() as n')).rows[0].n).toBe(1);
    expect(await count()).toBe(0);
  } finally { await db.close(); }
}, 30000);

test('delete_account removes only the caller and their rows', async () => {
  const { db, as, apply, count } = await setup();
  try {
    await as(owner);
    await apply({ id: crypto.randomUUID(), name: 'mine' });
    await as(other);
    await apply({ id: crypto.randomUUID(), name: 'theirs' }, null, 'talkgroup_lists', other);
    await apply({ id: crypto.randomUUID(), volume: 1, muted: false, polarity_inverted: false, theme: 'dark' } as never, null, 'settings', other);

    await db.exec('set role anon');
    await expect(db.query('select public.delete_account()')).rejects.toThrow(/permission denied/i);
    await as(null);
    await expect(db.query('select public.delete_account()')).rejects.toThrow(/Not signed in/);
    // The function takes no account argument, so another user's id cannot be supplied.
    await as(owner);
    await expect(db.query('select public.delete_account($1)', [other])).rejects.toThrow(/does not exist/i);
    await expect(db.query('delete from auth.users where id = $1', [other])).rejects.toThrow(/permission denied/i);

    await db.query('select public.delete_account()');
    await db.exec('reset role');
    const users = await db.query<{ id: string }>('select id from auth.users');
    expect(users.rows.map(row => row.id)).toEqual([other]);
    expect(Number((await db.query<{ n: string }>('select count(*) as n from public.talkgroup_lists where owner_id = $1', [owner])).rows[0].n)).toBe(0);
    await as(other);
    expect(await count()).toBe(1);
    expect(await count('settings')).toBe(1);
    // The deleted user's token no longer matches a user, so it cannot write rows back.
    await as(owner);
    await expect(apply({ id: crypto.randomUUID() })).rejects.toThrow(/foreign key|violates/i);
  } finally { await db.close(); }
}, 30000);
