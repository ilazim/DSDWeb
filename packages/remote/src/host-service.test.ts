// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { ClientConnection, RemoteError } from './client';
import { openHostDb } from './host-db';
import { generateIdentity } from './identity';
import { HostService } from './host-service';
import { linkPair } from './testing';
import { decodeSpectrum, downsampleSpectrum } from './spectrum';
import type { BuiltinRoleId } from './permissions';
import type { SignalDescription, SignalingAdapter } from './signaling';

let counter = 0;
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const slot = (tg: number) => ({ slot: 0, state: 2, protocol_label: 'P25', tg_id: tg, src_id: 9, tg_text: `TG ${tg}`, enc: false, key: 'secret' });

async function setup(role: BuiltinRoleId | null = 'listener', now?: () => number) {
  const [hostId, clientId] = await Promise.all([generateIdentity(), generateIdentity()]);
  const command = vi.fn(async (name: string): Promise<unknown> => ({ cmd: name, status: 'queued', secret: 'leak' }));
  const service = new HostService({ identity: hostId, db: await openHostDb(`svc-${counter++}`), command, now, spectrumIntervalMs: 100 });
  service.setEnabled(true);
  if (role) await service.members.put({ clientKey: clientId.publicKey, name: 'Phone', role });
  const { host, client } = linkPair();
  const connection = new ClientConnection({ link: client, identity: clientId, pinnedHostKey: hostId.publicKey, name: 'Phone' });
  const attached = service.attach(host, clientId.publicKey);
  return { service, command, hostId, clientId, connection, attached };
}

test('a member connects, gets filtered frames and runs only permitted commands', async () => {
  const { service, command, connection, clientId } = await setup('operator');
  const live: unknown[] = [];
  connection.onLive((frame) => live.push(frame));
  await connection.connect();
  service.publish('call', { type: 'call', seq: 1, slots: [slot(100)] });
  await tick();
  expect(JSON.stringify(live)).toContain('"tg_id":100');
  expect(JSON.stringify(live)).not.toContain('secret');
  expect(await connection.request('trunk_set', { value: 1 })).toEqual({ cmd: 'trunk_set', status: 'queued' });
  expect(command).toHaveBeenCalledWith('trunk_set', { value: 1 });
  await expect(connection.request('quit')).rejects.toMatchObject({ code: 'denied' });
  await expect(connection.request('list_commands')).rejects.toMatchObject({ code: 'unknown_command' });
  await expect(connection.request('rtl_set_freq', { value: 1, extra: 1 })).rejects.toMatchObject({ code: 'invalid_params' });
  expect(command).toHaveBeenCalledTimes(1);
  expect(service.clients()).toMatchObject([{ clientKey: clientId.publicKey, name: 'Phone', role: { name: 'Operator' } }]);
  await tick();
  const types = (await service.audit.recent()).map((row) => `${row.type}:${row.command ?? ''}`);
  expect(types).toEqual(expect.arrayContaining(['connected:', 'request:trunk_set', 'denied:quit', 'denied:list_commands', 'denied:rtl_set_freq']));
});

test('a Listener cannot tune and the denial is audited without reaching the decoder', async () => {
  const { service, command, connection } = await setup('listener');
  await connection.connect();
  await expect(connection.request('rtl_set_freq', { value: 400_000_000 })).rejects.toMatchObject({ code: 'denied' });
  expect(command).not.toHaveBeenCalled();
  await tick();
  expect((await service.audit.recent()).find((row) => row.type === 'denied')).toMatchObject({ command: 'rtl_set_freq', name: 'Phone' });
});

test('a device that is not a member is refused and logged', async () => {
  const { service, connection } = await setup(null);
  await expect(connection.connect()).rejects.toBeInstanceOf(RemoteError);
  await tick();
  expect((await service.audit.recent()).map((row) => row.type)).not.toContain('connected');
  expect(service.clients()).toEqual([]);
});

test('a connection from another key than the approved one is refused even if that key is a member', async () => {
  const [hostId, approved, intruder] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const service = new HostService({ identity: hostId, db: await openHostDb(`svc-${counter++}`), command: async () => ({}) });
  service.setEnabled(true);
  await service.members.put({ clientKey: intruder.publicKey, name: 'Other', role: 'owner' });
  const { host, client } = linkPair();
  service.attach(host, approved.publicKey);
  const connection = new ClientConnection({ link: client, identity: intruder, pinnedHostKey: hostId.publicKey });
  await expect(connection.connect()).rejects.toBeInstanceOf(RemoteError);
});

test('removing a member closes the connection at once and blocks a return', async () => {
  const { service, connection, clientId, hostId } = await setup('operator');
  const closed = vi.fn();
  connection.onClose(closed);
  await connection.connect();
  await service.remove(clientId.publicKey);
  await tick();
  expect(closed).toHaveBeenCalled();
  expect(service.clients()).toEqual([]);
  expect(await service.members.get(clientId.publicKey)).toBeUndefined();
  await expect(connection.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'closed' });
  const { host, client } = linkPair();
  service.attach(host, clientId.publicKey);
  const again = new ClientConnection({ link: client, identity: { publicKey: clientId.publicKey, sign: async () => '' }, pinnedHostKey: hostId.publicKey, timeoutMs: 200 });
  await expect(again.connect()).rejects.toBeTruthy();
  expect((await service.audit.recent()).map((row) => row.type)).toContain('member_removed');
});

test('a ban disconnects the device and prevents it from being paired again until removed', async () => {
  const { service, connection, clientId } = await setup('listener');
  try {
    const closed = vi.fn();
    connection.onClose(closed);
    await connection.connect();
    await service.ban(clientId.publicKey);
    expect(closed).toHaveBeenCalled();
    expect(service.clients()).toEqual([]);
    await expect(service.members.put({ clientKey: clientId.publicKey, name: 'New name', role: 'listener' })).rejects.toThrow('banned');
    const [ban] = await service.members.bans();
    expect(ban?.name).toBe('Phone');
    await service.unban(ban!.id);
    expect(await service.members.get(clientId.publicKey)).toBeUndefined();
    await expect(service.members.put({ clientKey: clientId.publicKey, name: 'New name', role: 'listener' })).resolves.toMatchObject({ name: 'New name' });
  } finally { service.setEnabled(false); }
});

test('an internet ban survives reopening the host database and applies to another device of the account', async () => {
  const [identity, first, second] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const dbName = `svc-${counter++}`;
  const db = await openHostDb(dbName);
  const command = async () => ({});
  const owner = new HostService({ identity, db, command });
  const account = { source: 'internet' as const, userId: 'test-account', role: 'listener' };
  await owner.members.put({ ...account, clientKey: first.publicKey, name: 'Phone' });
  await owner.members.put({ ...account, clientKey: second.publicKey, name: 'Tablet' });
  await owner.ban(first.publicKey);
  expect(await owner.members.list()).toEqual([]);
  db.close();

  const reopened = await openHostDb(dbName);
  try {
    const host = new HostService({ identity, db: reopened, command });
    expect(await host.members.isBanned(second.publicKey, account.userId)).toBe(true);
    await expect(host.members.put({ ...account, clientKey: second.publicKey, name: 'Tablet' })).rejects.toThrow('banned');
    expect(await host.members.isBanned(second.publicKey, 'other-account')).toBe(false);
  } finally { reopened.close(); }
});

test('turning sharing off disconnects everyone and refuses new links', async () => {
  const { service, connection } = await setup('listener');
  const closed = vi.fn();
  connection.onClose(closed);
  await connection.connect();
  service.setEnabled(false);
  await tick();
  expect(closed).toHaveBeenCalled();
  const { host } = linkPair();
  expect(service.attach(host, 'x')).toBeUndefined();
});

test('a role change takes effect on the open connection', async () => {
  const { service, connection, clientId } = await setup('operator');
  await connection.connect();
  await service.setRole(clientId.publicKey, 'listener');
  await expect(connection.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'denied' });
});

test('spectrum goes only to roles with live.spectrum, at most 10 per second, in 256 bins', async () => {
  let clock = 1000;
  const monitor = await setup('monitor', () => clock);
  const spectrum: { bins: string }[] = [];
  monitor.connection.onSpectrum((frame) => spectrum.push(frame));
  await monitor.connection.connect();
  const values = Float32Array.from({ length: 1024 }, (_, index) => (index === 500 ? 10 : -80));
  expect(monitor.service.publishSpectrum(values, 2_400_000)).toBe(true);
  clock += 50;
  expect(monitor.service.publishSpectrum(values, 2_400_000)).toBe(false);
  clock += 60;
  expect(monitor.service.publishSpectrum(values, 2_400_000)).toBe(true);
  await tick();
  expect(spectrum).toHaveLength(2);
  const decoded = decodeSpectrum(spectrum[0]!.bins);
  expect(decoded).toHaveLength(256);
  expect(Math.max(...decoded)).toBeGreaterThan(5);

  const listener = await setup('listener', () => clock);
  const none: unknown[] = [];
  listener.connection.onSpectrum((frame) => none.push(frame));
  await listener.connection.connect();
  clock += 500;
  expect(listener.service.publishSpectrum(values, 2_400_000)).toBe(false);
  await tick();
  expect(none).toEqual([]);
});

test('downsampling keeps the peak of each group', () => {
  const out = downsampleSpectrum(Float32Array.from({ length: 1024 }, (_, i) => (i === 7 ? 5 : -90)), 256);
  expect(out).toHaveLength(256);
  expect(out[1]).toBe(5);
  expect(downsampleSpectrum([1, 2, 3])).toHaveLength(3);
});


const sdpWith = (seed: number) => ['v=0', 's=-', 't=0 0', `a=fingerprint:sha-256 ${Array.from({ length: 32 }, (_, i) => ((i * 7 + seed) % 256).toString(16).padStart(2, '0')).join(':')}`, 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ''].join('\r\n');

function fakePeer() {
  const peer = {
    iceGatheringState: 'complete', connectionState: 'new', localDescription: undefined as { sdp: string } | undefined, remoteDescription: undefined as { sdp: string } | undefined,
    closed: false,
    addEventListener() {}, removeEventListener() {},
    async setRemoteDescription(description: { sdp: string }) { peer.remoteDescription = description; },
    async createAnswer() { return { type: 'answer', sdp: sdpWith(9) }; },
    async setLocalDescription(description: { sdp: string }) { peer.localDescription = description; },
    close() { peer.closed = true; },
  };
  return peer;
}

async function signaled(role: BuiltinRoleId | undefined, sharing = true) {
  const [hostId, clientId] = await Promise.all([generateIdentity(), generateIdentity()]);
  const service = new HostService({ identity: hostId, db: await openHostDb(`svc-${counter++}`), command: vi.fn(async () => ({})), peer: { createPeer: () => fakePeer() as unknown as RTCPeerConnection, timeoutMs: 20 } });
  service.setEnabled(sharing);
  let handler!: (offer: SignalDescription, from?: { clientKey: string; name: string }) => Promise<SignalDescription>;
  const adapter: SignalingAdapter = { offer: async () => { throw new Error('host only'); }, listen: (next) => { handler = next; return () => {}; } };
  const lookup = vi.fn(async () => role ? [{ clientKey: clientId.publicKey, userId: 'u1', role }] : []);
  service.serveSignaling(adapter, lookup);
  return { service, clientId, handler: handler, lookup, offer: { type: 'offer', sdp: sdpWith(1) } as SignalDescription };
}

test('internet signaling: a member of the account directory is answered and added with the directory role', async () => {
  const { service, clientId, handler, offer } = await signaled('operator');
  const answer = await handler(offer, { clientKey: clientId.publicKey, name: 'Phone' });
  expect(answer.type).toBe('answer');
  expect(await service.members.get(clientId.publicKey)).toMatchObject({ role: 'operator', name: 'Phone' });
});

test('internet signaling: a device the directory does not list, an unsigned offer and sharing off are refused', async () => {
  const stranger = await signaled(undefined);
  await expect(stranger.handler(stranger.offer, { clientKey: stranger.clientId.publicKey, name: 'X' })).rejects.toThrow(/not a member/);
  expect(await stranger.service.members.get(stranger.clientId.publicKey)).toBeUndefined();
  const unsigned = await signaled('listener');
  await expect(unsigned.handler(unsigned.offer)).rejects.toThrow(/not signed/);
  expect(unsigned.lookup).not.toHaveBeenCalled();
  const off = await signaled('listener', false);
  await expect(off.handler(off.offer, { clientKey: off.clientId.publicKey, name: 'X' })).rejects.toThrow(/Sharing is off/);
  expect(off.lookup).not.toHaveBeenCalled();
  const rows = (await stranger.service.audit.recent()).map((row) => row.type);
  expect(rows).toContain('pair_rejected');
});
