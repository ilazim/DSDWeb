// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { ClientConnection } from './client';
import { openHostDb } from './host-db';
import { generateIdentity } from './identity';
import { HostService } from './host-service';
import { ControlLock, hasControl, lockIdleMs, lockStateFor, mayTakeOver } from './lock';
import { builtinRoles } from './permissions';
import { linkPair } from './testing';

const a = { key: 'A', name: 'Ann' };
const b = { key: 'B', name: 'Bob' };

test('the first control command takes a free lock; others are refused while it is held', () => {
  const lock = new ControlLock();
  expect(lock.guard(a.key, a.name)).toBe(true);
  expect(lock.guard(b.key, b.name)).toBe(false);
  expect(lock.guard(a.key, a.name)).toBe(true);
  expect(lock.snapshot().holder).toEqual({ clientKey: 'A', name: 'Ann' });
});

test('the lock expires after 60 s without a control command, and activity keeps it', () => {
  let now = 0;
  const lock = new ControlLock({ now: () => now });
  const events: string[] = [];
  lock.onEvent((event) => events.push(`${event.type}:${event.holder?.name}`));
  lock.guard(a.key, a.name);
  now = lockIdleMs - 1;
  expect(lock.guard(b.key, b.name)).toBe(false);
  expect(lock.guard(a.key, a.name)).toBe(true); // refreshes
  now += lockIdleMs - 1;
  expect(lock.snapshot().holder?.name).toBe('Ann');
  expect(lock.snapshot().idleLeftMs).toBe(1);
  now += 1;
  expect(lock.tick()).toBe(true);
  expect(lock.snapshot().holder).toBeUndefined();
  expect(lock.guard(b.key, b.name)).toBe(true);
  expect(events).toEqual(['acquired:Ann', 'expired:Ann', 'acquired:Bob']);
});

test('a request is queued for the holder, granted at once when the lock is free, and cleared when the requester gets it', () => {
  const lock = new ControlLock();
  const events: string[] = [];
  lock.onEvent((event) => events.push(event.type));
  expect(lock.request(a.key, a.name)).toBe('granted');
  expect(lock.request(b.key, b.name)).toBe('queued');
  expect(lock.snapshot().requests).toEqual([{ clientKey: 'B', name: 'Bob' }]);
  expect(lock.release('B')).toBe(false); // not the holder
  expect(lock.release('A')).toBe(true);
  expect(lock.acquire('B', 'Bob')).toBe(true);
  expect(lock.snapshot().requests).toEqual([]);
  expect(events).toEqual(['acquired', 'requested', 'released', 'acquired']);
});

test('requests are capped and a client that leaves drops its hold and its request', () => {
  const lock = new ControlLock();
  lock.guard(a.key, a.name);
  for (let index = 0; index < 16; index++) expect(lock.request(`R${index}`, `r${index}`)).toBe('queued');
  expect(lock.request('R99', 'x')).toBe('full');
  expect(lock.request('R0', 'again')).toBe('queued');
  lock.drop('R0');
  expect(lock.snapshot().requests).toHaveLength(15);
  lock.drop('A');
  expect(lock.snapshot().holder).toBeUndefined();
});

test('a take-over replaces the holder and is reported with who lost it', () => {
  const lock = new ControlLock();
  const events: unknown[] = [];
  lock.onEvent((event) => events.push(event));
  lock.guard(a.key, a.name);
  lock.request(b.key, b.name);
  lock.takeOver(b.key, b.name);
  expect(lock.snapshot()).toMatchObject({ holder: { clientKey: 'B' }, requests: [] });
  expect(lock.guard(a.key, a.name)).toBe(false);
  expect(events.at(-1)).toEqual({ type: 'taken', holder: { clientKey: 'B', name: 'Bob' }, previous: { clientKey: 'A', name: 'Ann' } });
});

test('only roles with a control permission take part, and only member managers may take over or see the requests of others', () => {
  expect(hasControl(builtinRoles.listener)).toBe(false);
  expect(hasControl(builtinRoles.operator)).toBe(true);
  expect(mayTakeOver(builtinRoles.operator)).toBe(false);
  expect(mayTakeOver(builtinRoles.owner)).toBe(true);
  const snapshot = { holder: { clientKey: 'A', name: 'Ann' }, requests: [{ clientKey: 'B', name: 'Bob' }], idleLeftMs: 5000 };
  expect(lockStateFor(snapshot, 'B', builtinRoles.listener)).toBeUndefined();
  expect(lockStateFor(snapshot, 'B', builtinRoles.operator)).toEqual({ holder: { name: 'Ann', you: false }, requests: [], idleLeftMs: 5000 });
  expect(lockStateFor(snapshot, 'A', builtinRoles.operator)).toEqual({ holder: { name: 'Ann', you: true }, requests: ['Bob'], idleLeftMs: 5000 });
  expect(lockStateFor(snapshot, 'C', builtinRoles.owner)?.requests).toEqual(['Bob']);
});

let counter = 0;
async function rig(clock: { now: number }) {
  const hostId = await generateIdentity();
  const command = vi.fn(async (name: string): Promise<unknown> => name === 'get'
    ? { what: 'status', data: { type: 'status', seq: 1, synctype: 1 } } : { cmd: name, status: 'queued' });
  const service = new HostService({ identity: hostId, db: await openHostDb(`lock-${counter++}`), command, now: () => clock.now });
  service.setEnabled(true);
  const join = async (role: string, name: string) => {
    const id = await generateIdentity();
    await service.members.put({ clientKey: id.publicKey, name, role });
    const { host, client } = linkPair();
    const connection = new ClientConnection({ link: client, identity: id, pinnedHostKey: hostId.publicKey, name });
    service.attach(host, id.publicKey);
    const states: unknown[] = [];
    connection.onLock((state) => states.push(state));
    await connection.connect();
    return { id, connection, states };
  };
  return { service, command, join };
}
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test('the host refuses a control command from a client that does not hold the lock, for every control permission, and audits it', async () => {
  const clock = { now: 1000 };
  const { service, command, join } = await rig(clock);
  const ann = await join('operator', 'Ann');
  const bob = await join('operator', 'Bob');
  await expect(ann.connection.request('rtl_set_freq', { value: 400_000_000 })).resolves.toBeTruthy();
  await expect(bob.connection.request('rtl_set_freq', { value: 410_000_000 })).rejects.toMatchObject({ code: 'locked' });
  await expect(bob.connection.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'locked' });
  expect(command).toHaveBeenCalledTimes(1);
  // Reads need no lock.
  await expect(bob.connection.request('get', { what: 'status' })).resolves.toBeDefined();
  command.mockClear();
  command.mockImplementation(async (name: string) => ({ cmd: name, status: 'queued' }));
  await tick();
  const rows = (await service.audit.recent()).map((row) => `${row.type}:${row.command ?? ''}:${row.reason ?? ''}`);
  expect(rows).toEqual(expect.arrayContaining(['lock_acquired::', 'denied:rtl_set_freq:locked', 'denied:trunk_set:locked']));
  // Idle for 60 s: the lock lapses and Bob's tune goes through.
  clock.now += lockIdleMs;
  await expect(bob.connection.request('rtl_set_freq', { value: 410_000_000 })).resolves.toBeTruthy();
  await expect(ann.connection.request('rtl_set_freq', { value: 420_000_000 })).rejects.toMatchObject({ code: 'locked' });
  await tick();
  expect((await service.audit.recent()).map((row) => row.type)).toEqual(expect.arrayContaining(['lock_expired', 'lock_acquired']));
});

test('requesting, releasing and taking over the lock go through the host and tell the clients', async () => {
  const clock = { now: 1000 };
  const { service, command, join } = await rig(clock);
  const ann = await join('operator', 'Ann');
  const bob = await join('operator', 'Bob');
  const owner = await join('owner', 'Owner');
  const listener = await join('listener', 'Lia');
  await ann.connection.request('rtl_set_freq', { value: 400_000_000 });
  expect(await bob.connection.lock('request')).toBe('requested');
  await tick();
  const last = (states: unknown[]) => states.at(-1) as { holder: { name: string; you: boolean } | null; requests: string[] };
  expect(last(ann.states)).toMatchObject({ holder: { name: 'Ann', you: true }, requests: ['Bob'] });
  expect(last(bob.states)).toMatchObject({ holder: { name: 'Ann', you: false }, requests: [] });
  expect(last(owner.states).requests).toEqual(['Bob']);
  expect(listener.states).toEqual([]);

  // Only a member manager takes over; an operator cannot, and a listener has no lock at all.
  await expect(bob.connection.lock('takeover')).rejects.toMatchObject({ code: 'denied' });
  await expect(listener.connection.lock('request')).rejects.toMatchObject({ code: 'denied' });
  expect(await owner.connection.lock('takeover')).toBe('held');
  await expect(ann.connection.request('rtl_set_freq', { value: 1 })).rejects.toMatchObject({ code: 'locked' });
  await expect(owner.connection.request('rtl_set_freq', { value: 405_000_000 })).resolves.toBeTruthy();
  expect(await owner.connection.lock('release')).toBe('released');
  await expect(bob.connection.request('rtl_set_freq', { value: 406_000_000 })).resolves.toBeTruthy();
  expect(command).toHaveBeenCalledTimes(3);
  expect(service.lock.snapshot().holder?.name).toBe('Bob');
  await tick();
  const types = (await service.audit.recent()).map((row) => row.type);
  expect(types).toEqual(expect.arrayContaining(['lock_requested', 'lock_taken', 'lock_released']));
  expect((await service.audit.recent()).some((row) => row.type === 'denied' && row.command === 'lock.takeover')).toBe(true);
});

test('a client that disconnects or loses its control permissions gives up the lock', async () => {
  const clock = { now: 1000 };
  const { service, join } = await rig(clock);
  const ann = await join('operator', 'Ann');
  const bob = await join('operator', 'Bob');
  await ann.connection.request('rtl_set_freq', { value: 400_000_000 });
  await service.setRole(ann.id.publicKey, 'listener');
  await expect(bob.connection.request('rtl_set_freq', { value: 410_000_000 })).resolves.toBeTruthy();
  bob.connection.close();
  await tick();
  expect(service.lock.snapshot().holder).toBeUndefined();
});
