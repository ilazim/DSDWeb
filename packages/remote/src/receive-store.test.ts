// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { createReceivePreferenceStore } from './receive-store';
import type { ReceivePreferences } from './protocol';

const scope = { device: 'device A', host: 'host A', receiver: 'main' };
const requested = { selection: { kind: 'only', ids: [0, 42] }, audioMode: 'mix' } satisfies ReceivePreferences;

test('stores the request by device identity, pinned host and receiver across reloads', async () => {
  const database = 'receive-preferences-test';
  await createReceivePreferenceStore(database).save(scope, requested);
  const reloaded = createReceivePreferenceStore(database);
  await expect(reloaded.load(scope)).resolves.toEqual(requested);
  for (const other of [{ ...scope, device: 'device B' }, { ...scope, host: 'host B' }, { ...scope, receiver: 'other' }]) {
    await expect(reloaded.load(other)).resolves.toBeUndefined();
  }
  await reloaded.save(scope, { selection: { kind: 'only', ids: [] }, audioMode: 'priority' });
  await expect(createReceivePreferenceStore(database).load(scope)).resolves.toMatchObject({ selection: { kind: 'only', ids: [] } });
});

test('retains the last acknowledged request in memory if IndexedDB is unavailable', async () => {
  vi.stubGlobal('indexedDB', undefined);
  try {
    const store = createReceivePreferenceStore();
    await store.save(scope, requested);
    const loaded = await store.load(scope);
    expect(loaded).toEqual(requested);
    if (loaded?.selection.kind === 'only') loaded.selection.ids.push(99);
    await expect(store.load(scope)).resolves.toEqual(requested);
  } finally { vi.unstubAllGlobals(); }
});
