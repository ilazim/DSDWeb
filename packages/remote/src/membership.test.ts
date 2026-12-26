// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { AuditLog } from './audit';
import { ClientConnection } from './client';
import { deviceHolder, inviteTokenHash, signDeviceClaim, type DeviceClaimRow } from './device-claim';
import { buildDirectory, type DirectoryEntry } from './directory';
import { openHostDb } from './host-db';
import { HostService } from './host-service';
import { generateIdentity, type Identity } from './identity';
import { InviteStore, MembersStore } from './members';
import { linkPair } from './testing';

let counter = 0;
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const server = '11111111-1111-4111-8111-111111111111';
const ann = '22222222-2222-4222-8222-222222222222';
const bob = '33333333-3333-4333-8333-333333333333';

async function claim(identity: Identity, user: string, token = 'T'.repeat(22)): Promise<DeviceClaimRow & { claim: string }> {
  const hash = await inviteTokenHash(token);
  return { userId: user, deviceKey: identity.publicKey, proof: await signDeviceClaim(identity, { kind: 'invite', tokenHash: hash }, user), claim: hash, roleId: 'listener', expiresAt: null };
}

test('a device key counts only for the account that proved it', async () => {
  const [device, other] = await Promise.all([generateIdentity(), generateIdentity()]);
  const mine = await claim(device, ann);
  expect((await deviceHolder(server, device.publicKey, [mine]))?.userId).toBe(ann);
  // Bob copies Ann's public key and her proof, or signs with his own key: neither verifies for Bob.
  const stolen: DeviceClaimRow = { ...mine, userId: bob };
  const wrongKey: DeviceClaimRow = { ...(await claim(other, bob)), deviceKey: device.publicKey };
  expect(await deviceHolder(server, device.publicKey, [stolen])).toBeUndefined();
  expect(await deviceHolder(server, device.publicKey, [wrongKey])).toBeUndefined();
  // Bob registered the key first, with a bad proof: it does not block Ann, who is the only valid holder.
  expect((await deviceHolder(server, device.publicKey, [stolen, mine]))?.userId).toBe(ann);
  // A proof made for another invite or another server does not carry over.
  expect(await deviceHolder(server, device.publicKey, [{ ...mine, claim: await inviteTokenHash('other-token-other-token') }])).toBeUndefined();
  const forServer: DeviceClaimRow = { ...mine, claim: null, proof: await signDeviceClaim(device, { kind: 'server', serverId: server }, ann) };
  expect((await deviceHolder(server, device.publicKey, [forServer]))?.userId).toBe(ann);
  expect(await deviceHolder('44444444-4444-4444-8444-444444444444', device.publicKey, [forServer])).toBeUndefined();
  // An expired guest holds nothing; so does a row with a damaged proof.
  expect(await deviceHolder(server, device.publicKey, [{ ...mine, expiresAt: new Date(1000).toISOString() }], 2000)).toBeUndefined();
  expect(await deviceHolder(server, device.publicKey, [{ ...mine, proof: mine.proof.slice(0, -2) + 'AA' }])).toBeUndefined();
  // Two accounts with valid proofs for one key (the owner of the key signed for both): nobody holds it.
  expect(await deviceHolder(server, device.publicKey, [mine, await claim(device, bob)])).toBeUndefined();
});

test('the directory lists a device once, with its role, and leaves out everything that does not verify', async () => {
  const [phone, tablet, stray] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const rows = {
    serverId: server,
    members: [
      { user_id: ann, role_id: 'desk', expires_at: null },
      { user_id: bob, role_id: 'ghost', expires_at: null },
    ],
    devices: [
      { user_id: ann, device_key: phone.publicKey, proof: (await claim(phone, ann)).proof, claim: (await claim(phone, ann)).claim },
      { user_id: bob, device_key: tablet.publicKey, proof: (await claim(tablet, bob)).proof, claim: (await claim(tablet, bob)).claim },
      { user_id: bob, device_key: stray.publicKey, proof: null, claim: null },
      { user_id: 'not-a-member', device_key: stray.publicKey, proof: (await claim(stray, 'x')).proof, claim: (await claim(stray, 'x')).claim },
    ],
    roles: [{ id: 'desk', name: 'Desk', permissions: ['live.view', 'audio.listen'], talkgroups: null, muted_talkgroups: [9], delay_seconds: 20 }],
  };
  const out = await buildDirectory(rows);
  // Bob's role is gone from the roles table, so he is not listed; the unproven key is not listed.
  expect(out).toEqual([{ clientKey: phone.publicKey, userId: ann, role: 'desk', roleDef: { name: 'Desk', permissions: ['live.view', 'audio.listen'], mutedTalkgroups: [9], delaySeconds: 20 } }]);
  expect((await buildDirectory({ ...rows, members: [{ user_id: ann, role_id: 'desk', expires_at: new Date(5).toISOString() }] }, 10))).toEqual([]);
  expect((await buildDirectory({ ...rows, roles: [{ ...rows.roles[0]!, permissions: ['live.view', 'root'] }] }))).toEqual([]);
});

async function rig(entries: () => DirectoryEntry[] | Error, clock: { now: number }) {
  const hostId = await generateIdentity();
  const service = new HostService({
    identity: hostId, db: await openHostDb(`member-${counter++}`), command: vi.fn(async () => ({})), now: () => clock.now, recheckMs: 1000,
    peer: { createPeer: () => { throw new Error('no peer'); } },
  });
  service.setEnabled(true);
  let handler!: (offer: unknown, from?: { clientKey: string; name: string; userId?: string }) => Promise<unknown>;
  service.serveSignaling({ offer: async () => { throw new Error('host only'); }, listen: (next) => { handler = next as typeof handler; return () => {}; } },
    async () => { const value = entries(); if (value instanceof Error) throw value; return value; });
  void handler;
  return { service, hostId };
}

async function connectInternet(service: HostService, hostId: Identity, entry: DirectoryEntry, device: Identity) {
  await service.members.put({
    clientKey: entry.clientKey, name: 'Phone', role: entry.role, source: 'internet', userId: entry.userId,
    ...(entry.roleDef ? { roleDef: entry.roleDef } : {}), ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
  });
  const { host, client } = linkPair();
  const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: hostId.publicKey, name: 'Phone' });
  service.attach(host, device.publicKey);
  const closed = vi.fn();
  connection.onClose(closed);
  await connection.connect();
  return { connection, closed };
}

test('a revoked internet member is cut off by the next recheck, and so is a guest whose time is up', async () => {
  const device = await generateIdentity();
  const guest = await generateIdentity();
  const clock = { now: 1_000_000 };
  let list: DirectoryEntry[] | Error = [];
  const { service, hostId } = await rig(() => list, clock);
  const a: DirectoryEntry = { clientKey: device.publicKey, userId: ann, role: 'listener' };
  const g: DirectoryEntry = { clientKey: guest.publicKey, userId: bob, role: 'listener', expiresAt: clock.now + 60_000 };
  list = [a, g];
  const one = await connectInternet(service, hostId, a, device);
  const two = await connectInternet(service, hostId, g, guest);

  await service.recheck();
  expect(one.closed).not.toHaveBeenCalled();
  expect(two.closed).not.toHaveBeenCalled();

  // The guest's hour ends: the host closes the connection and forgets the member without any directory change.
  clock.now += 61_000;
  await service.recheck();
  await tick();
  expect(two.closed).toHaveBeenCalled();
  expect(one.closed).not.toHaveBeenCalled();
  expect(await service.members.get(guest.publicKey)).toBeUndefined();

  // The owner revokes Ann in the account; the host notices on the directory change.
  list = [];
  service.directoryChanged();
  await vi.waitFor(async () => {
    expect(one.closed).toHaveBeenCalled();
    expect(service.clients()).toEqual([]);
    const types = (await service.audit.recent()).map((row) => `${row.type}:${row.reason ?? ''}`);
    expect(types).toEqual(expect.arrayContaining(['guest_expired:expired', 'revoked:revoked']));
  }, { timeout: 5000, interval: 10 });
});

test('a role edited in the account applies to the open connection at the next recheck; an unreachable directory closes it only after repeated failures', async () => {
  const device = await generateIdentity();
  const clock = { now: 1000 };
  let list: DirectoryEntry[] | Error = [];
  const { service, hostId } = await rig(() => list, clock);
  const entry: DirectoryEntry = { clientKey: device.publicKey, userId: ann, role: 'desk', roleDef: { name: 'Desk', permissions: ['live.view', 'control.tune'] } };
  list = [entry];
  const { connection, closed } = await connectInternet(service, hostId, entry, device);
  await expect(connection.request('rtl_set_freq', { value: 400_000_000 })).resolves.toBeTruthy();
  list = [{ ...entry, roleDef: { name: 'Desk', permissions: ['live.view'] } }];
  await service.recheck();
  await expect(connection.request('rtl_set_freq', { value: 410_000_000 })).rejects.toMatchObject({ code: 'denied' });

  list = new Error('offline');
  await service.recheck(); await service.recheck();
  expect(closed).not.toHaveBeenCalled();
  await service.recheck();
  await tick();
  expect(closed).toHaveBeenCalled();
});

test('a guest expires on the first recheck at the deadline even when the account directory is unreachable', async () => {
  const device = await generateIdentity();
  const clock = { now: 5000 };
  const guest: DirectoryEntry = { clientKey: device.publicKey, userId: ann, role: 'listener', expiresAt: 6000 };
  let list: DirectoryEntry[] | Error = [guest];
  const { service, hostId } = await rig(() => list, clock);
  try {
    const { closed } = await connectInternet(service, hostId, guest, device);
    list = new Error('offline');
    await service.recheck();
    expect(closed).not.toHaveBeenCalled();

    clock.now = 6000;
    await service.recheck();
    expect(closed).toHaveBeenCalledOnce();
    expect(await service.members.get(device.publicKey)).toBeUndefined();
    expect(await service.audit.recent()).toContainEqual(expect.objectContaining({ type: 'guest_expired', reason: 'expired' }));
  } finally { service.close(); }
});

test('an internet link uses the current role at authentication and cannot reconnect after revocation', async () => {
  const device = await generateIdentity();
  const previous: DirectoryEntry = { clientKey: device.publicKey, userId: ann, role: 'operator' };
  let list: DirectoryEntry[] = [{ ...previous, role: 'listener' }];
  const { service, hostId } = await rig(() => list, { now: 5000 });
  try {
    // The offer stored Operator, but the role was changed before the data channels opened.
    const { connection } = await connectInternet(service, hostId, previous, device);
    expect(service.clients()).toMatchObject([{ role: { name: 'Listener' } }]);
    await expect(connection.request('rtl_set_freq', { value: 400_000_000 })).rejects.toMatchObject({ code: 'denied' });
    await expect(connection.history('events')).rejects.toMatchObject({ code: 'denied' });
    connection.close();

    // The local member still exists; revocation in the directory wins before the next periodic recheck.
    expect(await service.members.get(device.publicKey)).toBeDefined();
    list = [];
    const { host, client } = linkPair();
    service.attach(host, device.publicKey);
    await expect(new ClientConnection({ link: client, identity: device, pinnedHostKey: hostId.publicKey }).connect())
      .rejects.toMatchObject({ code: 'unauthorized' });
    expect(service.clients()).toEqual([]);
  } finally { service.close(); }
});

test('an open account session cannot inherit another account’s membership for the same device key', async () => {
  const device = await generateIdentity();
  const original: DirectoryEntry = { clientKey: device.publicKey, userId: ann, role: 'listener' };
  let list = [original];
  const { service, hostId } = await rig(() => list, { now: 5000 });
  try {
    const { closed } = await connectInternet(service, hostId, original, device);
    expect(service.accountOnline(ann)).toBe(true);
    const replacement = { ...original, userId: bob, role: 'operator' };
    list = [replacement];
    await service.members.put({ ...replacement, name: 'Phone', source: 'internet' });
    await service.recheck();
    expect(closed).toHaveBeenCalledOnce();
    expect(service.accountOnline(ann)).toBe(false);
    expect(service.accountOnline(bob)).toBe(false);
  } finally { service.close(); }
});

test('the LAN host also drops an expired guest and a member whose custom role was removed', async () => {
  const clock = { now: 5000 };
  const hostId = await generateIdentity();
  const service = new HostService({ identity: hostId, db: await openHostDb(`member-${counter++}`), command: async () => ({}), now: () => clock.now });
  service.setEnabled(true);
  const id = await generateIdentity();
  await service.members.put({ clientKey: id.publicKey, name: 'Guest', role: 'listener', expiresAt: clock.now + 1000 });
  const { host, client } = linkPair();
  const connection = new ClientConnection({ link: client, identity: id, pinnedHostKey: hostId.publicKey });
  service.attach(host, id.publicKey);
  const closed = vi.fn();
  connection.onClose(closed);
  await connection.connect();
  clock.now += 1001;
  await service.recheck();
  await tick();
  expect(closed).toHaveBeenCalled();
  // An expired guest is refused when it comes back.
  await service.members.put({ clientKey: id.publicKey, name: 'Guest', role: 'listener', expiresAt: clock.now - 1 });
  const again = linkPair();
  service.attach(again.host, id.publicKey);
  await expect(new ClientConnection({ link: again.client, identity: id, pinnedHostKey: hostId.publicKey, timeoutMs: 300 }).connect()).rejects.toBeTruthy();
});

test('the internet offer is answered only for the account whose channel it came on, with a verified key', async () => {
  const device = await generateIdentity();
  const clock = { now: 1000 };
  const entry: DirectoryEntry = { clientKey: device.publicKey, userId: ann, role: 'listener' };
  const { service } = await rig(() => [entry], clock);
  let handler!: (offer: { type: 'offer'; sdp: string }, from?: { clientKey: string; name: string; userId?: string }) => Promise<unknown>;
  const adapter = { offer: async () => { throw new Error('x'); }, listen: (next: typeof handler) => { handler = next; return () => {}; } };
  service.serveSignaling(adapter as never, async () => [entry]);
  const offer = { type: 'offer' as const, sdp: 'v=0\r\na=fingerprint:sha-256 ' + Array(32).fill('AA').join(':') + '\r\n' };
  // The same key offered on Bob's channel is refused: Bob holds no verified claim on it.
  await expect(handler(offer, { clientKey: device.publicKey, name: 'x', userId: bob })).rejects.toThrow(/not a member/);
  expect(await service.members.get(device.publicKey)).toBeUndefined();
});

test('invite grants are listed with their role, and a key that is also an account device is listed for nobody', async () => {
  const [phone, tablet] = await Promise.all([generateIdentity(), generateIdentity()]);
  const rows = { serverId: server, members: [], devices: [], roles: [], grants: [
    { id: 'g1', device_key: phone.publicKey, role_id: 'listener', expires_at: null },
    { id: 'g2', device_key: tablet.publicKey, role_id: 'ghost', expires_at: null },
    { id: 'g3', device_key: tablet.publicKey, role_id: 'monitor', expires_at: new Date(5).toISOString() },
  ] };
  expect(await buildDirectory(rows, 10)).toEqual([{ clientKey: phone.publicKey, userId: 'invite:g1', role: 'listener' }]);
  expect(await buildDirectory({ ...rows, grants: [rows.grants[0]!, { ...rows.grants[0]!, id: 'g4' }] }, 10)).toEqual([]);
  expect(await buildDirectory({ ...rows, grants: [{ ...rows.grants[0]!, expires_at: new Date(5).toISOString() }] }, 10)).toEqual([]);
});

test('an invite device is answered only for its own grant, is cut off when the grant is revoked, and stays out once banned', async () => {
  const [device, hostId] = await Promise.all([generateIdentity(), generateIdentity()]);
  const clock = { now: 1000 };
  const entry: DirectoryEntry = { clientKey: device.publicKey, userId: 'invite:g1', role: 'listener' };
  let list: DirectoryEntry[] = [entry];
  const service = new HostService({
    identity: hostId, db: await openHostDb(`member-${counter++}`), command: vi.fn(async () => ({})), now: () => clock.now, recheckMs: 1000,
    peer: { createPeer: () => { throw new Error('no peer'); } },
  });
  service.setEnabled(true);
  let handler!: (offer: { type: 'offer'; sdp: string }, from?: { clientKey: string; name: string; userId?: string }) => Promise<unknown>;
  service.serveSignaling({ offer: async () => { throw new Error('host only'); }, listen: (next) => { handler = next as typeof handler; return () => {}; } },
    async () => list);
  const offer = { type: 'offer' as const, sdp: 'v=0\r\na=fingerprint:sha-256 ' + Array(32).fill('AA').join(':') + '\r\n' };
  // The mailbox names another grant, or an account channel, for the same key: the host does not answer.
  await expect(handler(offer, { clientKey: device.publicKey, name: 'x', userId: 'invite:g2' })).rejects.toThrow(/not a member/);
  await expect(handler(offer, { clientKey: device.publicKey, name: 'x', userId: ann })).rejects.toThrow(/not a member/);

  const joined = await connectInternet(service, hostId, entry, device);
  await service.recheck();
  expect(joined.closed).not.toHaveBeenCalled();
  list = [];
  service.directoryChanged();
  await vi.waitFor(async () => {
    expect(joined.closed).toHaveBeenCalled();
    expect(await service.members.get(device.publicKey)).toBeUndefined();
  }, { timeout: 5000, interval: 10 });

  list = [entry];
  await service.members.put({ clientKey: device.publicKey, name: 'Phone', role: 'listener', source: 'internet', userId: entry.userId });
  await service.ban(device.publicKey);
  await expect(handler(offer, { clientKey: device.publicKey, name: 'x', userId: 'invite:g1' })).rejects.toThrow(/banned/);
});

test('an internet invite closes connected devices by its issuing ID, without changing the grant identity or other invites', async () => {
  const [phone, tablet] = await Promise.all([generateIdentity(), generateIdentity()]);
  const first: DirectoryEntry = { clientKey: phone.publicKey, userId: 'invite:g1', role: 'listener', inviteId: 'i1', inviteName: 'First team' };
  const second: DirectoryEntry = { clientKey: tablet.publicKey, userId: 'invite:g2', role: 'listener', inviteId: 'i2', inviteName: 'Second team' };
  const { service, hostId } = await rig(() => [first, second], { now: 1000 });
  try {
    const one = await connectInternet(service, hostId, first, phone);
    const two = await connectInternet(service, hostId, second, tablet);
    expect(service.clientDetails().map((client) => client.inviteName)).toEqual(['First team', 'Second team']);
    expect(await service.members.get(phone.publicKey)).toMatchObject({ inviteId: 'i1', userId: 'invite:g1' });
    await service.disconnectInternetInvite('i1');
    expect(one.closed).toHaveBeenCalledOnce();
    expect(two.closed).not.toHaveBeenCalled();
    expect(await service.members.get(phone.publicKey)).toBeUndefined();
  } finally { service.close(); }
});

test('invites: use limit, expiry, one device counting once, list and revoke', async () => {
  let clock = 1000;
  const invites = new InviteStore(await openHostDb(`inv-${counter++}`), () => clock);
  await invites.add({ id: 'multi', role: 'listener', label: 'Crew', expires: 5000, maxUses: 2, guestSeconds: 3600 });
  await invites.add({ id: 'short', role: 'monitor', label: 'Brief', expires: 1500 });
  await expect(invites.add({ id: 'bad', role: 'listener', label: 'x', expires: 5000, maxUses: 0 })).rejects.toThrow();
  await expect(invites.add({ id: 'bad', role: 'listener', label: 'x', expires: 5000, maxUses: 101 })).rejects.toThrow();
  await expect(invites.add({ id: 'bad', role: 'listener', label: 'x', expires: 5000, guestSeconds: 5 })).rejects.toThrow();
  expect((await invites.list()).map((row) => row.id)).toEqual(['multi', 'short']);
  expect(await invites.consume('multi', 'K1')).toMatchObject({ useCount: 1, guestSeconds: 3600 });
  expect(await invites.consume('multi', 'K1')).toMatchObject({ useCount: 1 });
  expect(await invites.consume('multi', 'K2')).toMatchObject({ useCount: 2 });
  expect(await invites.consume('multi', 'K3')).toBeUndefined();
  expect((await invites.list()).map((row) => row.id)).toEqual(['short']);
  clock = 1600;
  expect(await invites.consume('short', 'K1')).toBeUndefined();
  expect(await invites.list()).toEqual([]);
  await invites.add({ id: 'gone', role: 'listener', label: 'x', expires: 9000 });
  expect(await invites.remove('gone')).toBe(true);
  expect(await invites.consume('gone', 'K1')).toBeUndefined();
});

test('a LAN invite admits one device atomically and a spent key cannot undo removal', async () => {
  const db = await openHostDb(`admit-${counter++}`);
  const [phone, tablet] = await Promise.all([generateIdentity(), generateIdentity()]);
  const invites = new InviteStore(db, () => 1000);
  const members = new MembersStore(db, () => 1000);
  await invites.add({ id: 'one', role: 'listener', label: 'Desk', expires: 5000, guestSeconds: 60 });
  const result = await Promise.allSettled([members.admitLan(phone.publicKey, 'Phone', 'one'), members.admitLan(tablet.publicKey, 'Tablet', 'one')]);
  expect(result.map((entry) => entry.status).sort()).toEqual(['fulfilled', 'rejected']);
  const [admitted] = await members.list();
  expect(admitted).toMatchObject({ role: 'listener', expiresAt: 61_000 });
  await members.setRole(admitted.clientKey, 'monitor');
  await expect(members.admitLan(admitted.clientKey, 'Renamed', 'one')).resolves.toMatchObject({ member: { role: 'monitor' }, changed: false });
  await members.remove(admitted.clientKey);
  await expect(members.admitLan(admitted.clientKey, 'Removed', 'one')).rejects.toThrow(/already used/);
  await expect(members.admitLan(admitted.clientKey, 'Removed')).rejects.toThrow(/not a member/);
  expect(await members.list()).toEqual([]);
});

test('new LAN invites cut off live access and reconnect, attribute by invite ID, and respect independent guest duration', async () => {
  const [hostId, phone, tablet, desk] = await Promise.all(Array.from({ length: 4 }, () => generateIdentity()));
  const clock = { now: 1000 };
  const service = new HostService({ identity: hostId, db: await openHostDb(`admit-${counter++}`), command: async () => ({}), now: () => clock.now });
  service.setEnabled(true);
  const add = (id: string, expires: number | null, guestSeconds?: number) => service.invites.add({
    id, role: 'listener', label: 'Same receiver', inviteName: id, hostComment: 'private', expires, guestSeconds, boundAccess: true,
  });
  const attach = (device: typeof phone) => {
    const { host, client } = linkPair();
    service.attach(host, device.publicKey);
    return new ClientConnection({ link: client, identity: device, pinnedHostKey: hostId.publicKey });
  };
  try {
    await add('Finite invite', 3000, 60);
    await add('No expiry', null);
    await add('No expiry, guest', null, 60);
    await service.members.admitLan(phone.publicKey, 'Phone', 'Finite invite');
    await service.members.admitLan(tablet.publicKey, 'Tablet', 'No expiry');
    await service.members.admitLan(desk.publicKey, 'Desk', 'No expiry, guest');
    expect(await service.members.get(desk.publicKey)).toMatchObject({ expiresAt: 61_000 });
    expect((await service.invites.list()).map((invite) => invite.id)).toContain('No expiry');
    const finite = attach(phone);
    const forever = attach(tablet);
    await Promise.all([finite.connect(), forever.connect()]);
    expect(service.clientDetails()).toMatchObject([
      { name: 'Phone', inviteName: 'Finite invite', role: { name: 'Listener' } },
      { name: 'Tablet', inviteName: 'No expiry', role: { name: 'Listener' } },
    ]);
    expect(service.clientDetails()[0]).not.toHaveProperty('hostComment');

    // The host checks the clock on traffic, before its regular membership recheck. The client is told the stop is final.
    clock.now = 3000;
    await expect(finite.request('get', { what: 'status' })).rejects.toMatchObject({ code: 'denied' });
    await expect(service.members.admitLan(phone.publicKey, 'Phone')).rejects.toThrow(/not a member/);
    await expect(service.members.admitLan(phone.publicKey, 'Phone', 'Finite invite')).rejects.toThrow(/expired/);
    await expect(service.members.admitLan(tablet.publicKey, 'Renamed tablet')).resolves.toMatchObject({
      member: { name: 'Renamed tablet', role: 'listener', inviteId: 'No expiry' }, changed: false,
    });
    const closed = vi.fn();
    forever.onClose(closed);
    await service.revokeLanInvite('No expiry');
    expect(closed).toHaveBeenCalledOnce();
    await expect(service.members.admitLan(tablet.publicKey, 'Tablet')).rejects.toThrow(/not a member/);
  } finally { service.close(); }
});

test('a receiver invite spends one use across routes and keeps the same access deadline and host role', async () => {
  const mailbox = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';
  const db = await openHostDb(`receiver-invite-${counter++}`);
  let now = 1000;
  const members = new MembersStore(db, () => now);
  const invites = new InviteStore(db, () => now);
  try {
    const [phone, tablet] = await Promise.all([generateIdentity(), generateIdentity()]);
    await invites.add({ id: 'shared', label: 'Receiver', role: 'listener', expires: 45_000, guestSeconds: 60,
      boundAccess: true, routes: { lan: true, mailbox } });
    expect(await invites.consume('shared', phone.publicKey)).toBeUndefined();
    await expect(members.admitHostedInvite(phone.publicKey, 'Phone', 'shared', 'other')).rejects.toThrow(/route/);
    const first = await members.admitLan(phone.publicKey, 'Phone', 'shared');
    await members.setRole(phone.publicKey, 'monitor');
    now += 1000;
    await expect(members.admitHostedInvite(phone.publicKey, 'Phone', 'shared', mailbox)).resolves.toMatchObject({
      member: { addedAt: first.member.addedAt, expiresAt: 45_000, role: 'monitor', inviteId: 'shared' }, changed: false,
    });
    await expect(members.admitHostedInvite(tablet.publicKey, 'Tablet', 'shared', mailbox)).rejects.toThrow(/already used/);
    await expect(members.put({ clientKey: phone.publicKey, name: 'Phone', role: 'owner', source: 'internet' })).rejects.toThrow(/bound/);
    expect((await invites.get('shared'))?.useCount).toBe(1);
    await expect(invites.remove('shared')).resolves.toBe(true);
    await expect(members.admitLan(phone.publicKey, 'Phone')).rejects.toThrow(/not a member/);
    await expect(members.admitHostedInvite(phone.publicKey, 'Phone', 'shared', mailbox)).rejects.toThrow();
  } finally { db.close(); }
});

test('concurrent LAN and hosted redemption cannot spend the same single use on two devices', async () => {
  const mailbox = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';
  const db = await openHostDb(`receiver-race-${counter++}`);
  const members = new MembersStore(db);
  const invites = new InviteStore(db);
  try {
    const [lan, hosted] = await Promise.all([generateIdentity(), generateIdentity()]);
    await invites.add({ id: 'one', label: 'Receiver', role: 'listener', expires: null, boundAccess: true, routes: { lan: true, mailbox } });
    const results = await Promise.allSettled([members.admitLan(lan.publicKey, 'LAN', 'one'),
      members.admitHostedInvite(hosted.publicKey, 'Hosted', 'one', mailbox)]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await invites.get('one'))?.useCount).toBe(1);
    expect(await members.list()).toHaveLength(1);
  } finally { db.close(); }
});

test('audit: filter by type or member, export as JSON and CSV with spreadsheet formulas defused, and the cap holds', async () => {
  let clock = 0;
  const log = new AuditLog(await openHostDb(`audit-${counter++}`), { max: 5, now: () => ++clock * 1000 });
  await log.add({ type: 'connected', clientKey: 'KA', name: 'Ann' });
  await log.add({ type: 'denied', clientKey: 'KB', name: '=HYPERLINK("x")', command: 'quit', reason: 'denied, "really"' });
  await log.add({ type: 'request', clientKey: 'KA', name: 'Ann', command: 'rtl_set_freq' });
  expect((await log.query({ types: ['denied'] })).map((row) => row.clientKey)).toEqual(['KB']);
  expect((await log.query({ clientKey: 'KA' })).map((row) => row.type)).toEqual(['request', 'connected']);
  expect((await log.query({ from: 2000, to: 2000 })).map((row) => row.type)).toEqual(['denied']);
  expect((await log.query({ types: ['denied'], clientKey: 'KA' }))).toEqual([]);

  const json = JSON.parse(await log.exportJson({ clientKey: 'KA' })) as { type: string }[];
  expect(json.map((row) => row.type)).toEqual(['connected', 'request']);
  const csv = (await log.exportCsv()).trimEnd().split('\r\n');
  expect(csv[0]).toBe('time,type,name,clientKey,command,reason,detail');
  expect(csv).toHaveLength(4);
  expect(csv[2]).toContain(`'=HYPERLINK(""x"")`);
  expect(csv[2]).toContain('"denied, ""really"""');
  expect(csv[1]!.startsWith('1970-01-01T00:00:01.000Z,connected,Ann,KA')).toBe(true);

  for (let index = 0; index < 10; index++) await log.add({ type: 'request', command: `c${index}` });
  expect(await log.query({})).toHaveLength(5);
  expect((await log.query({}))[0]?.command).toBe('c9');
});
