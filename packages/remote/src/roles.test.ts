// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { openHostDb } from './host-db';
import { MembersStore } from './members';
import { builtinRoles } from './permissions';
import { parseCustomRole, resolveMemberRole, roleFromRow, RolesStore } from './roles';

let counter = 0;
const open = () => openHostDb(`roles-${counter++}`);
const key = (letter: string) => letter.repeat(87);

test('a custom role is validated strictly and keeps every field the owner set', () => {
  const role = parseCustomRole('night-desk', { name: ' Night desk ', permissions: ['live.view', 'audio.listen', 'audio.talkgroups'], talkgroups: [100, 200], mutedTalkgroups: [300], delaySeconds: 120 });
  expect(role).toEqual({ name: 'Night desk', permissions: ['live.view', 'audio.listen', 'audio.talkgroups'], talkgroups: [100, 200], mutedTalkgroups: [300], delaySeconds: 120 });
});

test('invalid roles are refused: ids, names, permissions, duplicates, delay, talkgroups and extra fields', () => {
  const good = { name: 'X', permissions: ['live.view'] };
  for (const id of ['', 'Upper', '1x', 'a b', 'x'.repeat(33), 'owner', 'listener', 'feed']) expect(() => parseCustomRole(id, good), id).toThrow();
  expect(() => parseCustomRole('a', { ...good, name: '' })).toThrow();
  expect(() => parseCustomRole('a', { ...good, name: '   ' })).toThrow();
  expect(() => parseCustomRole('a', { ...good, name: 'bad\u0000name' })).toThrow();
  expect(() => parseCustomRole('a', { ...good, permissions: ['root'] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, permissions: ['live.view', 'live.view'] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, delaySeconds: 121 })).toThrow();
  expect(() => parseCustomRole('a', { ...good, delaySeconds: -1 })).toThrow();
  expect(() => parseCustomRole('a', { ...good, delaySeconds: 1.5 })).toThrow();
  expect(() => parseCustomRole('a', { ...good, talkgroups: [-1] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, talkgroups: [0x1000000] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, talkgroups: [1, 1] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, mutedTalkgroups: [1.5] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, receivers: ['not a receiver'] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, receivers: ['receiver-2', 'receiver-2'] })).toThrow();
  expect(() => parseCustomRole('a', { ...good, admin: true })).toThrow();
  expect(() => parseCustomRole('a', null)).toThrow();
  expect(parseCustomRole('a', { ...good, delaySeconds: 0 }).delaySeconds).toBe(0);
});

test('decrypted audio is never added: it is in the role only when the owner listed it', () => {
  expect(parseCustomRole('a', { name: 'X', permissions: ['audio.listen'] }).permissions).not.toContain('audio.decrypted');
  expect(parseCustomRole('b', { name: 'Y', permissions: ['audio.listen', 'audio.decrypted'] }).permissions).toContain('audio.decrypted');
  expect(builtinRoles.owner.permissions).not.toContain('audio.decrypted');
});

test('a role row from the account is accepted only when it validates', () => {
  expect(roleFromRow({ id: 'desk', name: 'Desk', permissions: ['live.view'], talkgroups: null, muted_talkgroups: [5], delay_seconds: 30 }))
    .toEqual({ name: 'Desk', permissions: ['live.view'], mutedTalkgroups: [5], delaySeconds: 30 });
  expect(roleFromRow({ id: 'desk', name: 'Desk', permissions: ['live.view', 'sudo'] })).toBeUndefined();
  expect(roleFromRow({ id: 'desk', name: 'Desk', permissions: ['live.view'], delay_seconds: 3600 })).toBeUndefined();
  expect(roleFromRow({ id: 'owner', name: 'Owner', permissions: ['live.view'] })).toBeUndefined();
});

test('the store saves, lists, resolves and removes roles, and refuses removing one that is in use', async () => {
  const db = await open();
  const roles = new RolesStore(db);
  const members = new MembersStore(db, Date.now, roles);
  await expect(members.put({ clientKey: key('A'), name: 'x', role: 'desk' })).rejects.toThrow(/Unknown role/);
  await roles.put('desk', { name: 'Desk', permissions: ['live.view', 'audio.listen'], delaySeconds: 30 });
  expect(await roles.resolve('desk')).toMatchObject({ name: 'Desk', delaySeconds: 30 });
  expect(await roles.resolve('listener')).toBe(builtinRoles.listener);
  expect(await roles.resolve('nobody')).toBeUndefined();
  expect((await roles.list()).map((entry) => entry.id)).toEqual(['desk']);
  await expect(roles.put('owner', { name: 'Owner', permissions: [] })).rejects.toThrow();
  await members.put({ clientKey: key('A'), name: 'x', role: 'desk' });
  await expect(roles.remove('desk')).rejects.toThrow(/still used/);
  await members.setRole(key('A'), 'listener');
  expect(await roles.remove('desk')).toBe(true);
  expect(await roles.resolve('desk')).toBeUndefined();
});

test('a stored role that no longer validates grants nothing, and a member with a missing role gets no role', async () => {
  const db = await open();
  const roles = new RolesStore(db);
  await db.put('roles', { id: 'broken', name: 'Broken', permissions: ['members.manage', 'not-a-permission'] });
  expect(await roles.resolve('broken')).toBeUndefined();
  expect(await roles.list()).toEqual([]);
  const record = { clientKey: key('B'), name: 'x', role: 'gone', addedAt: 1 };
  expect(await resolveMemberRole(record, roles)).toBeUndefined();
  expect(await resolveMemberRole({ ...record, role: 'owner' }, roles)).toBe(builtinRoles.owner);
  // An internet member carries the definition the host validated; a damaged one is refused.
  expect(await resolveMemberRole({ ...record, role: 'desk', source: 'internet', roleDef: { name: 'D', permissions: ['live.view'] } }, roles)).toMatchObject({ name: 'D' });
  expect(await resolveMemberRole({ ...record, role: 'desk', source: 'internet', roleDef: { name: 'D', permissions: ['root'] } }, roles)).toBeUndefined();
  expect(await resolveMemberRole({ ...record, role: 'desk', source: 'internet' }, roles)).toBeUndefined();
});

test('the local store needs no upgrade for Encryption metadata: built-ins come from code, custom roles are left as the owner saved them', async () => {
  const name = `roles-upgrade-${counter++}`;
  // A store as the previous release left it: a member on each built-in, a custom role that copies Operator, one that ticks nothing new.
  const before = await openHostDb(name);
  const copy = ['live.view', 'live.spectrum', 'audio.listen', 'history.events', 'history.recordings', 'control.tune', 'control.trunking'];
  await new RolesStore(before).put('ops-copy', { name: 'Ops copy', permissions: copy });
  await before.put('members', { clientKey: key('C'), name: 'o', role: 'owner', addedAt: 1 });
  await before.put('members', { clientKey: key('D'), name: 'p', role: 'operator', addedAt: 1 });
  before.close();

  const roles = new RolesStore(await openHostDb(name));
  for (const role of ['owner', 'operator'] as const) expect(await roles.resolve(role)).toMatchObject({ permissions: expect.arrayContaining(['live.encryption']) });
  for (const id of ['listener', 'monitor', 'feed'] as const) expect((await roles.resolve(id))?.permissions).not.toContain('live.encryption');
  // The owner's own copy of Operator is theirs: it does not gain the flag until they tick it.
  expect((await roles.get('ops-copy'))?.permissions).toEqual(copy);
  expect(await roles.put('ops-copy', { name: 'Ops copy', permissions: [...copy, 'live.encryption'] })).toMatchObject({ permissions: expect.arrayContaining(['live.encryption']) });
  // No stored role can use a built-in id, so no stored Owner or Operator row can exist to be left behind.
  await expect(roles.put('operator', { name: 'Operator', permissions: copy })).rejects.toThrow();
  expect(builtinRoles.owner.permissions).toContain('live.encryption');
});

test('at most 20 custom roles', async () => {
  const roles = new RolesStore(await open());
  for (let index = 0; index < 20; index++) await roles.put(`r${index}`, { name: `R${index}`, permissions: [] });
  await expect(roles.put('extra', { name: 'E', permissions: [] })).rejects.toThrow(/Too many/);
  await roles.put('r3', { name: 'Changed', permissions: ['live.view'] });
});
