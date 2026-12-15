// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { parseSyncRow, type SyncRow, type SyncTable } from '@dsdweb/shared';
import { openSyncStore, type SyncRemote } from './store';
import { createSupabaseRemote, describeMailError } from './supabase';
import type { SupabaseClient } from '@supabase/supabase-js';

const ownerId = '70ff0c67-aa49-4df3-a257-7ecc878ed082';
const otherId = '70ff0c67-aa49-4df3-a257-7ecc878ed083';
const rowId = '70ff0c67-aa49-4df3-a257-7ecc878ed084';
const start = Date.parse('2026-12-14T00:00:00Z');

/** Behaves like apply_sync_row: the server stamps every accepted write and the first writer wins. */
class MemoryRemote implements SyncRemote {
  readonly ownerId = ownerId;
  readonly rows = new Map<string, SyncRow>();
  readonly outbound: SyncRow[] = [];
  readonly bases: (string | null)[] = [];
  offline = false;
  serverClock = Date.parse('2026-12-14T12:00:00Z');
  purged = 0;

  async push<T extends SyncTable>(table: T, row: SyncRow<T>, base: string | null) {
    if (this.offline) throw new Error('Offline');
    this.outbound.push(structuredClone(row));
    this.bases.push(base);
    const key = `${table}:${row.id}`;
    const existing = this.rows.get(key);
    if (base !== null && !existing) return null;
    if (existing && existing.updated_at !== base) return parseSyncRow(table, existing);
    const stamp = new Date(this.serverClock += 1000).toISOString();
    const stored = { ...row, updated_at: stamp, deleted_at: row.deleted_at && stamp };
    this.rows.set(key, structuredClone(stored));
    return parseSyncRow(table, stored);
  }

  async *pull<T extends SyncTable>(table: T) {
    for (const [key, row] of this.rows) if (key.startsWith(`${table}:`)) yield parseSyncRow(table, row);
  }

  async purge() { return this.purged; }
}

test('offline mutations survive reopening; adoption is explicit and account-scoped', async () => {
  const database = crypto.randomUUID();
  const remote = new MemoryRemote();
  let store = await openSyncStore(database);
  const row = await store.forScope().put('talkgroup_lists', { name: 'Local' });
  await store.sync(remote);
  expect(remote.outbound).toEqual([]);
  await store.adoptLocal(ownerId);
  expect(await store.forScope().list('talkgroup_lists')).toEqual([]);
  expect(await store.forScope(otherId).list('talkgroup_lists')).toEqual([]);
  remote.offline = true;
  await expect(store.sync(remote)).rejects.toThrow('Offline');
  store.close();
  store = await openSyncStore(database);
  expect(await store.forScope(ownerId).pendingCount()).toBe(1);
  remote.offline = false;
  await store.sync(remote);
  expect(remote.outbound).toEqual([row]);
  expect(await store.forScope(ownerId).pendingCount()).toBe(0);
  store.close();
});

test('the server version decides conflicts, not device clocks', async () => {
  // Device A's clock is a year ahead, device B's is correct. B's later edit must still win.
  let clockA = start + 365 * 86_400_000;
  let clockB = start;
  const remote = new MemoryRemote();
  const a = await openSyncStore(crypto.randomUUID(), () => clockA);
  const b = await openSyncStore(crypto.randomUUID(), () => clockB);
  const local = a.forScope(ownerId);
  const peer = b.forScope(ownerId);
  await local.put('talkgroup_lists', { name: 'Created on A' }, rowId);
  await a.sync(remote);
  await b.sync(remote);
  expect((await peer.get('talkgroup_lists', rowId))?.name).toBe('Created on A');

  clockB += 1000;
  await peer.put('talkgroup_lists', { name: 'B edits later' }, rowId);
  clockA += 1000;
  await local.put('talkgroup_lists', { name: 'A edits offline with a fast clock' }, rowId);
  await b.sync(remote);
  await a.sync(remote);
  expect((await local.get('talkgroup_lists', rowId))?.name).toBe('B edits later');
  expect(await local.pendingCount()).toBe(0);

  // A device with a slow clock still gets its edit accepted when it holds the current version.
  clockB -= 10 * 86_400_000;
  await peer.put('talkgroup_lists', { name: 'B with a slow clock' }, rowId);
  await b.sync(remote);
  await a.sync(remote);
  expect((await local.get('talkgroup_lists', rowId))?.name).toBe('B with a slow clock');

  // Deleting wins over a stale edit from another device, whatever either clock says.
  clockA += 1000;
  await local.put('talkgroup_lists', { name: 'Stale edit' }, rowId);
  await peer.remove('talkgroup_lists', rowId);
  await b.sync(remote);
  await a.sync(remote);
  expect(await local.list('talkgroup_lists')).toEqual([]);
  expect(await local.list('talkgroup_lists', true)).toHaveLength(1);
  expect(await local.pendingCount()).toBe(0);
  a.close();
  b.close();
});

test('a device that was offline past the tombstone retention cannot resurrect purged rows', async () => {
  const remote = new MemoryRemote();
  const a = await openSyncStore(crypto.randomUUID(), () => start);
  const b = await openSyncStore(crypto.randomUUID(), () => start);
  const local = a.forScope(ownerId);
  const sleeper = b.forScope(ownerId);
  await local.put('talkgroup_lists', { name: 'Doomed' }, rowId);
  await local.put('talkgroup_lists', { name: 'Kept' });
  await a.sync(remote);
  await b.sync(remote);
  await local.remove('talkgroup_lists', rowId);
  await a.sync(remote);
  remote.rows.delete(`talkgroup_lists:${rowId}`); // purged on the server
  // The sleeping device edits the purged row while offline, then comes back.
  await sleeper.put('talkgroup_lists', { name: 'Zombie edit' }, rowId);
  await b.sync(remote);
  expect(remote.rows.has(`talkgroup_lists:${rowId}`)).toBe(false);
  expect(await sleeper.list('talkgroup_lists', true)).toHaveLength(1);
  expect(await sleeper.pendingCount()).toBe(0);
  // A device that did not edit it drops its stale copy after a full pull.
  await a.sync(remote);
  expect(await local.list('talkgroup_lists', true)).toHaveLength(1);
  a.close();
  b.close();
});

test('an edit made during upload stays pending', async () => {
  const store = await openSyncStore(crypto.randomUUID(), () => start);
  const local = store.forScope(ownerId);
  const remote = new MemoryRemote();
  const originalPush = remote.push.bind(remote);
  const spy = vi.spyOn(remote, 'push').mockImplementationOnce(async (table, row, base) => {
    await local.put('talkgroup_lists', { name: 'While uploading' }, rowId);
    return originalPush(table, row, base);
  });
  await local.put('talkgroup_lists', { name: 'Before' }, rowId);
  await store.sync(remote);
  expect(await local.pendingCount()).toBe(1);
  await store.sync(remote);
  expect(spy.mock.calls).toHaveLength(2);
  expect(await local.pendingCount()).toBe(0);
  expect((await local.get('talkgroup_lists', rowId))?.name).toBe('While uploading');
  expect(remote.rows.get(`talkgroup_lists:${rowId}`)).toMatchObject({ name: 'While uploading' });
  store.close();
});

test('sync asks the server to purge, and clearing a scope leaves other scopes alone', async () => {
  const remote = new MemoryRemote();
  remote.purged = 3;
  const store = await openSyncStore(crypto.randomUUID(), () => start);
  await store.forScope(ownerId).put('talkgroup_lists', { name: 'Mine' });
  await store.forScope(otherId).put('talkgroup_lists', { name: 'Theirs' });
  await store.forScope().put('talkgroup_lists', { name: 'Anonymous' });
  expect(await store.sync(remote)).toMatchObject({ purged: 3 });
  await store.clearScope(ownerId);
  expect(await store.forScope(ownerId).list('talkgroup_lists', true)).toEqual([]);
  expect(await store.forScope(otherId).list('talkgroup_lists')).toHaveLength(1);
  expect(await store.forScope().list('talkgroup_lists')).toHaveLength(1);
  store.close();
});

test('no outbound sync payload contains device keys, even in nested channel entries', async () => {
  const store = await openSyncStore(crypto.randomUUID());
  const local = store.forScope(ownerId);
  const offending = { name: 'Map', key_store: 'local-only', entries: [{ channel_number: 10, frequency_hz: 851000000,
    name: 'Channel', mode: 'p25' as const, single_key_hex: 'secret', keys_hex_csv: '/secret' }] };
  const row = await local.put('channel_maps', offending, rowId);
  const remote = new MemoryRemote();
  await store.sync(remote);
  expect(remote.outbound).toEqual([row]);
  const rpc = vi.fn(async (_method, args) => ({ data: args.sync_row, error: null }));
  const supabase = createSupabaseRemote({ rpc } as unknown as SupabaseClient, ownerId);
  await supabase.push('channel_maps', { ...row, ...offending }, null);
  for (const payload of [...remote.outbound, ...rpc.mock.calls]) {
    expect(JSON.stringify(payload)).not.toMatch(/key_store|single_key|keys_hex|local-only|secret/);
  }
  store.close();
});

test('the Supabase remote sends the known server version and treats a null winner as purged', async () => {
  const rpc = vi.fn(async (method: string, _args?: unknown) => ({ data: method === 'purge_sync_tombstones' ? 4 : null, error: null }));
  const remote = createSupabaseRemote({ rpc } as unknown as SupabaseClient, ownerId);
  const row = parseSyncRow('talkgroup_lists', { id: rowId, name: 'x', updated_at: new Date(start).toISOString(), deleted_at: null });
  expect(await remote.push('talkgroup_lists', row, '2026-12-01T00:00:00.000Z')).toBeNull();
  expect(rpc.mock.calls[0][1]).toMatchObject({ sync_owner: ownerId, sync_table: 'talkgroup_lists', sync_base: '2026-12-01T00:00:00.000Z' });
  expect(await remote.purge!()).toBe(4);
});

test('sign-in mail failures are explained', () => {
  expect(describeMailError({ status: 429, message: 'email rate limit exceeded' })).toMatch(/Too many sign-in emails/);
  expect(describeMailError({ code: 'over_email_send_rate_limit', message: 'x' })).toMatch(/Too many sign-in emails/);
  expect(describeMailError({ message: 'For security purposes, you can only request this after 52 seconds.' })).toMatch(/Too many/);
  expect(describeMailError({ code: 'email_address_not_authorized', message: 'Email address not authorized' })).toMatch(/could not be sent.*approved addresses/);
  expect(describeMailError({ message: 'Error sending magic link email' })).toMatch(/could not be sent/);
  expect(describeMailError({ message: 'Something else' })).toBe('Something else');
});
