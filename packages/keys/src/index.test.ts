// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { expect, test, vi } from 'vitest';
import { openSyncStore, type SyncRemote } from '@dsdweb/sync';
import type { RadioKey, SyncRow, SyncTable } from '@dsdweb/shared';
import { openKeyStore } from './index';

const secret = '00112233445566778899aabbccddeeff';
const name = 'Private test profile';
const keys: RadioKey[] = [{ kind: 'm17-aes', value: secret }, { kind: 'basic-privacy', value: 0 }];

test('stores ciphertext under one non-extractable device key across concurrent opens', async () => {
  const database = crypto.randomUUID();
  const [first, second] = await Promise.all([openKeyStore(database), openKeyStore(database)]);
  const profile = await first.put({ name, keys });
  expect(await second.get(profile.id)).toEqual(profile);
  const raw = await openDB(database);
  const deviceKey = await raw.get('device', 'wrapping-key');
  expect(deviceKey.extractable).toBe(false);
  const encrypted = await raw.get('profiles', profile.id);
  expect(Object.keys(encrypted).sort()).toEqual(['bytes', 'iv']);
  expect(new TextDecoder().decode(encrypted.bytes)).not.toMatch(new RegExp(`${name}|${secret}`));
  raw.close();
  first.close();
  second.close();
  const reopened = await openKeyStore(database);
  expect(await reopened.list()).toEqual([profile]);
  await reopened.remove(profile.id);
  expect(await reopened.get(profile.id)).toBeUndefined();
  reopened.close();
});

test('encrypted files move between devices; bad passwords and tampering leave profiles untouched', async () => {
  const source = await openKeyStore(crypto.randomUUID());
  const target = await openKeyStore(crypto.randomUUID());
  const profile = await source.put({ name, keys });
  const passphrase = 'test-only passphrase for backup';
  const file = await source.exportFile(passphrase);
  expect(file).not.toContain(secret);
  expect(file).not.toContain(name);
  expect(await source.exportFile(passphrase)).not.toEqual(file);
  await expect(target.importFile(file, 'wrong')).rejects.toThrow('invalid file or passphrase');
  const modified = JSON.parse(file);
  modified.ciphertext = (modified.ciphertext[0] === 'A' ? 'B' : 'A') + modified.ciphertext.slice(1);
  await expect(target.importFile(JSON.stringify(modified), passphrase)).rejects.toThrow('invalid file or passphrase');
  expect(await target.list()).toEqual([]);
  expect(await target.importFile(file, passphrase)).toBe(1);
  expect(await target.list()).toEqual([profile]);
  source.close();
  target.close();
});

test('sync sends only sync rows while a real device key profile exists', async () => {
  const vault = await openKeyStore(crypto.randomUUID());
  const profile = await vault.put({ name, keys });
  const store = await openSyncStore(crypto.randomUUID());
  const ownerId = crypto.randomUUID();
  const push = vi.fn<(table: SyncTable, row: SyncRow) => void>();
  const remote: SyncRemote = { ownerId, async push(table, row) { push(table, row); return row; }, async *pull() {} };
  const row = await store.forScope(ownerId).put('talkgroup_lists', { name: 'Sync this' });
  await store.sync(remote);
  expect(push.mock.calls).toEqual([['talkgroup_lists', row]]);
  expect(JSON.stringify(push.mock.calls)).not.toMatch(new RegExp(`${secret}|${name}|${profile.id}`));
  expect(await vault.get(profile.id)).toEqual(profile);
  vault.close();
  store.close();
});
