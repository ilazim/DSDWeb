// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { parseSyncRow, type SyncRow, type SyncTable } from '@dsdweb/shared';
import { openSyncStore, type SyncRemote } from './store';
import { createSupabaseRemote } from './supabase';
import type { SupabaseClient } from '@supabase/supabase-js';

const ownerId = '70ff0c67-aa49-4df3-a257-7ecc878ed082';
const otherId = '70ff0c67-aa49-4df3-a257-7ecc878ed083';
const rowId = '70ff0c67-aa49-4df3-a257-7ecc878ed084';
const start = Date.parse('2026-12-14T00:00:00Z');

class MemoryRemote implements SyncRemote {
  readonly ownerId = ownerId;
  readonly rows = new Map<string, SyncRow>();
  readonly outbound: SyncRow[] = [];
  offline = false;

  async push<T extends SyncTable>(table: T, row: SyncRow<T>) {
    if (this.offline) throw new Error('Offline');
    this.outbound.push(structuredClone(row));
    const key = `${table}:${row.id}`;
    const existing = this.rows.get(key);
    const winner = existing && existing.updated_at >= row.updated_at ? existing : row;
    this.rows.set(key, structuredClone(winner));
    return parseSyncRow(table, winner);
  }

  async *pull<T extends SyncTable>(table: T) {
    for (const [key, row] of this.rows) if (key.startsWith(`${table}:`)) yield parseSyncRow(table, row);
  }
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

test('newer rows and tombstones win, ties keep the remote row', async () => {
  let now = start;
  const remote = new MemoryRemote();
  const a = await openSyncStore(crypto.randomUUID(), () => now);
  const b = await openSyncStore(crypto.randomUUID(), () => now);
  const local = a.forScope(ownerId);
  const peer = b.forScope(ownerId);
  await local.put('talkgroup_lists', { name: 'Older' }, rowId);
  await peer.put('talkgroup_lists', { name: 'Tie winner' }, rowId);
  await b.sync(remote);
  await a.sync(remote);
  expect((await local.get('talkgroup_lists', rowId))?.name).toBe('Tie winner');
  now += 100;
  await local.put('talkgroup_lists', { name: 'Newest' }, rowId);
  await a.sync(remote);
  await b.sync(remote);
  expect((await peer.get('talkgroup_lists', rowId))?.name).toBe('Newest');
  now += 100;
  await peer.put('talkgroup_lists', { name: 'Stale' }, rowId);
  now += 100;
  await local.remove('talkgroup_lists', rowId);
  await a.sync(remote);
  await b.sync(remote);
  expect(await peer.list('talkgroup_lists')).toEqual([]);
  expect(await peer.list('talkgroup_lists', true)).toMatchObject([{ id: rowId, deleted_at: new Date(now).toISOString() }]);
  expect(await peer.pendingCount()).toBe(0);
  a.close();
  b.close();
});

test('an edit made during upload stays pending', async () => {
  const store = await openSyncStore(crypto.randomUUID(), () => start);
  const local = store.forScope(ownerId);
  const remote = new MemoryRemote();
  const originalPush = remote.push.bind(remote);
  const spy = vi.spyOn(remote, 'push').mockImplementationOnce(async (table, row) => {
    await local.put('talkgroup_lists', { name: 'While uploading' }, rowId);
    return originalPush(table, row);
  });
  await local.put('talkgroup_lists', { name: 'Before' }, rowId);
  await store.sync(remote);
  expect(await local.pendingCount()).toBe(1);
  await store.sync(remote);
  expect(spy.mock.calls).toHaveLength(2);
  expect(await local.pendingCount()).toBe(0);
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
  await supabase.push('channel_maps', { ...row, ...offending });
  for (const payload of [...remote.outbound, ...rpc.mock.calls]) {
    expect(JSON.stringify(payload)).not.toMatch(/key_store|single_key|keys_hex|local-only|secret/);
  }
  store.close();
});
