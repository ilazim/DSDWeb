// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { AuditLog } from './audit';
import { openHostDb } from './host-db';
import { generateIdentity } from './identity';
import { InviteStore, MembersStore } from './members';

let counter = 0;
const open = () => openHostDb(`test-host-${counter++}`);
const key = async () => (await generateIdentity()).publicKey;

test('members persist across reopen and can be changed and removed', async () => {
  const name = `persist-${counter++}`;
  let db = await openHostDb(name);
  const clientKey = await key();
  let clock = 100;
  const store = new MembersStore(db, () => clock);
  await store.put({ clientKey, name: ' Phone\n', role: 'listener' });
  db.close();
  db = await openHostDb(name);
  const again = new MembersStore(db, () => clock);
  expect(await again.list()).toEqual([{ clientKey, name: 'Phone', role: 'listener', addedAt: 100 }]);
  clock = 200;
  await again.touch(clientKey);
  await again.setRole(clientKey, 'operator');
  expect(await again.get(clientKey)).toMatchObject({ role: 'operator', lastSeen: 200, addedAt: 100 });
  expect(await again.remove(clientKey)).toBe(true);
  expect(await again.remove(clientKey)).toBe(false);
  expect(await again.get(clientKey)).toBeUndefined();
});

test('refuses a malformed key, an unknown role, and ignores updates for strangers', async () => {
  const store = new MembersStore(await open());
  await expect(store.put({ clientKey: 'short', name: 'x', role: 'listener' })).rejects.toThrow();
  await expect(store.put({ clientKey: await key(), name: 'x', role: 'root' as 'owner' })).rejects.toThrow();
  expect(await store.setRole(await key(), 'owner')).toBeUndefined();
  await store.touch(await key());
  expect(await store.list()).toEqual([]);
});

test('an invite works once and not after it expires', async () => {
  let clock = 1000;
  const invites = new InviteStore(await open(), () => clock);
  await invites.add({ id: 'a', role: 'listener', label: 'x', expires: 2000 });
  await invites.add({ id: 'b', role: 'monitor', label: 'x', expires: 1500 });
  expect(await invites.check('a')).toMatchObject({ role: 'listener' });
  expect(await invites.consume('a', 'K1')).toMatchObject({ id: 'a' });
  expect(await invites.consume('a', 'K2')).toBeUndefined();
  // The same device pairing again uses nothing.
  expect(await invites.consume('a', 'K1')).toMatchObject({ id: 'a' });
  expect(await invites.check('a')).toBeUndefined();
  expect(await invites.check('a', 'K1')).toMatchObject({ id: 'a' });
  clock = 1600;
  expect(await invites.consume('b', 'K1')).toBeUndefined();
  expect(await invites.check('nope')).toBeUndefined();
});

test('the audit log keeps newest first, trims to its limit, cleans text and exports', async () => {
  let clock = 0;
  const log = new AuditLog(await open(), { max: 3, now: () => ++clock });
  let changes = 0;
  log.onChange(() => changes++);
  for (const command of ['a', 'b', 'c', 'd']) await log.add({ type: 'request', command, clientKey: 'K' });
  expect((await log.recent()).map((row) => row.command)).toEqual(['d', 'c', 'b']);
  expect(await log.recent(1)).toHaveLength(1);
  await log.add({ type: 'denied', reason: 'bad\u0000\nreason', name: 'x'.repeat(200) });
  const [latest] = await log.recent();
  expect(latest).toMatchObject({ type: 'denied', reason: 'bad  reason' });
  expect(latest!.name).toHaveLength(64);
  expect(changes).toBe(5);
  const exported = JSON.parse(await log.exportJson()) as Record<string, unknown>[];
  expect(exported).toHaveLength(3);
  expect(exported[0]).not.toHaveProperty('id');
  await log.clear();
  expect(await log.recent()).toEqual([]);
});
