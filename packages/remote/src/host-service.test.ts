// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { ClientConnection, RemoteError } from './client';
import { openHostDb } from './host-db';
import { generateIdentity, type Identity } from './identity';
import { HostService } from './host-service';
import { linkPair } from './testing';
import {
  constellationPoints, decodeConstellation, decodeEye, decodeSpectrum, downsampleConstellation, downsampleSpectrum,
  encodeConstellation, encodeEye, eyeSamples, trimEye,
} from './spectrum';
import type { BuiltinRoleId } from './permissions';
import { inviteTokenHash } from './device-claim';
import { encodePairOffer, hostedPairingId } from './pairing';
import { internetRtcConfig } from './peer';
import { inviteOptionsCommand, issueInviteCommand } from './invite-issuance';
import type { SignalDescription, SignalingAdapter } from './signaling';

let counter = 0;
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const slot = (tg: number) => ({ slot: 0, state: 2, protocol_label: 'P25', tg_id: tg, src_id: 9, tg_text: `TG ${tg}`, enc: false, kind: 2, key: 'secret' });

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
  await vi.waitFor(async () => {
    const types = (await service.audit.recent()).map((row) => `${row.type}:${row.command ?? ''}`);
    expect(types).toEqual(expect.arrayContaining(['connected:', 'request:trunk_set', 'denied:quit', 'denied:list_commands', 'denied:rtl_set_freq']));
  }, { timeout: 5000, interval: 10 });
});

test('a Listener cannot tune and the denial is audited without reaching the decoder', async () => {
  const { service, command, connection } = await setup('listener');
  await connection.connect();
  await expect(connection.request('rtl_set_freq', { value: 400_000_000 })).rejects.toMatchObject({ code: 'denied' });
  expect(command).not.toHaveBeenCalled();
  await vi.waitFor(async () => {
    expect((await service.audit.recent()).find((row) => row.type === 'denied')).toMatchObject({ command: 'rtl_set_freq', name: 'Phone' });
  }, { timeout: 5000, interval: 10 });
});

test('only a current unified Owner may issue a guest invite through the connected receiver', async () => {
  const { service, command, hostId } = await setup(null);
  const issue = vi.fn(async (_options, allowed: () => Promise<boolean>) => {
    if (!await allowed()) throw new RemoteError('denied', 'Owner access ended.');
    return { key: 'fixture', link: 'https://app.example.test/' };
  });
  const stop = service.setInviteIssuer({ routes: { lan: true, internet: false }, issue });
  const options = { role: 'listener', label: 'Guest receiver', uses: 1, hours: 24 };
  async function connect(role: string) {
    const identity = await generateIdentity();
    const id = `invite-${role}`;
    await service.invites.add({ id, role, label: 'Receiver', expires: null, routes: { lan: true }, boundAccess: true });
    await service.members.admitLan(identity.publicKey, role, id);
    const pair = linkPair();
    service.attach(pair.host, identity.publicKey, undefined, id);
    const client = new ClientConnection({ link: pair.client, identity, pinnedHostKey: hostId.publicKey });
    await client.connect();
    return { client, key: identity.publicKey, id };
  }
  try {
    await service.saveRole('named-owner', { name: 'Owner', permissions: ['members.manage', 'live.view'] });
    for (const role of ['operator', 'listener', 'named-owner']) {
      const { client } = await connect(role);
      await expect(client.request(inviteOptionsCommand)).rejects.toMatchObject({ code: 'denied' });
      await expect(client.request(issueInviteCommand, options)).rejects.toMatchObject({ code: 'denied' });
      client.close();
    }
    expect(issue).not.toHaveBeenCalled();
    const { client, key, id } = await connect('owner');
    await expect(client.request(inviteOptionsCommand)).resolves.toEqual({ lan: true, internet: false });
    await expect(client.request(issueInviteCommand, { ...options, role: 'owner' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(client.request(issueInviteCommand, { ...options, endpoint: 'https://untrusted.test' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(client.request(issueInviteCommand, options)).resolves.toMatchObject({ link: 'https://app.example.test/' });
    await service.setRole(key, 'operator');
    await expect(client.request(issueInviteCommand, options)).rejects.toMatchObject({ code: 'denied' });
    expect(issue).toHaveBeenCalledOnce();
    await service.revokeReceiverInvite(id);
    expect(await issue.mock.calls[0][1]()).toBe(false);
    expect(command).not.toHaveBeenCalled();
  } finally { stop(); service.close(); }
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

test('constellation and eye encodings are bounded, peak-scaled and keep silence silent', () => {
  const constellation = decodeConstellation(encodeConstellation([0.5, -1, 2, 0]));
  expect(constellation).toHaveLength(4);
  expect(constellation[0]).toBeCloseTo(0.25, 1);
  expect(constellation[1]).toBeCloseTo(-0.5, 1);
  expect(constellation[2]).toBeCloseTo(1, 1);
  expect(decodeEye(encodeEye([0, Number.NaN, 0]))).toEqual(new Float32Array([0, 0, 0]));
  // An odd byte count cannot form a pair and is trimmed rather than trusted.
  expect(decodeConstellation(encodeEye([1, -1, 0.5]))).toHaveLength(2);
});

test('constellation stride and eye tail keep the newest decoder data within the bound', () => {
  const points = Float32Array.from({ length: 16 }, (_, at) => at);
  expect(downsampleConstellation(points, 4)).toEqual(new Float32Array([0, 1, 4, 5, 8, 9, 12, 13]));
  expect(downsampleConstellation(points).length).toBeLessThanOrEqual(constellationPoints * 2);
  expect(trimEye(Float32Array.from({ length: 10 }, (_, at) => at), 4)).toEqual(new Float32Array([6, 7, 8, 9]));
  expect(trimEye(new Float32Array(4096)).length).toBe(eyeSamples);
});

test('plots go only to roles with live.spectrum in full mode, bounded, at most 10 per second', async () => {
  let clock = 1000;
  const monitor = await setup('monitor', () => clock);
  const frames: { kind: string; bins: string; samplesPerSymbol?: number }[] = [];
  monitor.connection.onSpectrum((frame) => frames.push(frame));
  await monitor.connection.connect();
  const snapshot = {
    rate: 2_400_000,
    spectrum: Float32Array.from({ length: 1024 }, (_, index) => (index === 500 ? 10 : -80)),
    constellation: Float32Array.from({ length: 2 * 512 }, (_, at) => (at % 2 ? -0.5 : 0.25)),
    eye: Float32Array.from({ length: 2048 }, (_, at) => ((at % 32) - 16) / 8),
    samplesPerSymbol: 8,
  };
  expect(monitor.service.publishPlots(snapshot, 450_000_000)).toBe(true);
  expect(monitor.service.publishPlots(snapshot, 450_000_000)).toBe(false);
  clock += 101;
  expect(monitor.service.publishPlots(snapshot, 450_000_000)).toBe(true);
  await tick();
  expect(frames.map((frame) => frame.kind)).toEqual(['spectrum', 'constellation', 'eye', 'spectrum', 'constellation', 'eye']);
  expect(decodeSpectrum(frames[0]!.bins)).toHaveLength(256);
  const constellation = decodeConstellation(frames[1]!.bins);
  expect(constellation.length).toBeGreaterThan(1);
  expect(constellation.length).toBeLessThanOrEqual(constellationPoints * 2);
  expect(Math.max(...Array.from({ length: constellation.length }, (_, at) => Math.abs(constellation[at]!)))).toBeLessThanOrEqual(1);
  expect(decodeEye(frames[2]!.bins)).toHaveLength(eyeSamples);
  expect(frames[2]!.samplesPerSymbol).toBe(8);
  for (const frame of frames) expect(frame.bins.length).toBeLessThanOrEqual(1024);

  // Low and audio-only modes receive no plot data at all, and full restores it.
  monitor.connection.setMode('low');
  await tick();
  clock += 500;
  expect(monitor.service.publishPlots(snapshot, 450_000_000)).toBe(false);
  monitor.connection.setMode('audio');
  await tick();
  clock += 500;
  expect(monitor.service.publishPlots(snapshot, 450_000_000)).toBe(false);
  await tick();
  expect(frames).toHaveLength(6);
  monitor.connection.setMode('full');
  await tick();
  clock += 500;
  expect(monitor.service.publishPlots(snapshot, 450_000_000)).toBe(true);
  await tick();
  expect(frames).toHaveLength(9);

  const listener = await setup('listener', () => clock);
  const none: unknown[] = [];
  listener.connection.onSpectrum((frame) => none.push(frame));
  await listener.connection.connect();
  clock += 500;
  expect(listener.service.publishPlots(snapshot, 450_000_000)).toBe(false);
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

test('a hosted receiver offer uses the same admission and loses access on local revocation', async () => {
  const [host, phone] = await Promise.all([generateIdentity(), generateIdentity()]);
  const db = await openHostDb(`svc-${counter++}`);
  const mailbox = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';
  const inviteId = 'fixture-receiver-invite';
  const digest = await inviteTokenHash(inviteId);
  const makePeer = vi.fn(() => fakePeer() as unknown as RTCPeerConnection);
  const lanConfig = { iceServers: [] };
  const service = new HostService({ db, identity: host, command: vi.fn(async () => ({})),
    peer: { rtcConfig: lanConfig, createPeer: makePeer, timeoutMs: 5 } });
  const relay = vi.fn(async () => undefined);
  const active = vi.fn(async () => true);
  const publish = vi.fn(async () => true);
  const attempt = '9c898756-720f-43c6-a4ad-24136e7e6e1c';
  const signal = new AbortController().signal;
  service.setEnabled(true);
  try {
    await service.invites.add({ id: inviteId, label: 'Receiver', role: 'listener', expires: null,
      boundAccess: true, routes: { lan: true, mailbox, digest } });
    const encode = (binding: string) => encodePairOffer(phone, { hostKey: host.publicKey, name: 'Phone', inviteId: binding, offer: { type: 'offer', sdp: sdpWith(1) } });
    const code = await encode(inviteId);
    const pairing = { inviteId, attempt, signal, active, publish, answered: async () => true, useRelay: false };
    const direct = await encode(await hostedPairingId(inviteId, mailbox, attempt, false));
    const relayed = await encode(await hostedPairingId(inviteId, mailbox, attempt, true));
    const relayPairing = { ...pairing, useRelay: true, relay };
    await expect(service.answerHostedInvite(direct, mailbox, { ...pairing, attempt: '0b42c031-d8de-487c-84e8-cd2952f3257f' })).rejects.toThrow(/attempt/);
    await expect(service.answerHostedInvite(direct, mailbox, { ...pairing, active: async () => false })).rejects.toThrow(/ended/);
    await expect(service.answerHostedInvite(relayed, mailbox, relayPairing)).rejects.toThrow(/active member/);
    expect(makePeer).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
    await expect(service.answerLanInvite(code)).resolves.toMatch(/^dsdweb1\./);
    expect(makePeer).toHaveBeenLastCalledWith(lanConfig);
    await expect(service.answerHostedInvite(direct, mailbox, pairing)).resolves.toMatch(/^dsdweb1\./);
    expect(makePeer).toHaveBeenLastCalledWith(internetRtcConfig);
    await expect(service.answerHostedInvite(relayed, mailbox, { ...pairing, useRelay: true })).rejects.toThrow(/relay is not enabled/);
    expect(makePeer).toHaveBeenCalledTimes(2);
    await expect(service.answerHostedInvite(relayed, mailbox, relayPairing)).resolves.toMatch(/^dsdweb1\./);
    expect(relay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientKey: phone.publicKey }));
    expect((await service.invites.get(inviteId))?.useCount).toBe(1);

    const connected = async () => {
      const { host: serverLink, client } = linkPair();
      service.attach(serverLink, phone.publicKey, undefined, inviteId);
      const connection = new ClientConnection({ link: client, identity: phone, pinnedHostKey: host.publicKey });
      await connection.connect();
      const close = vi.fn();
      connection.onClose(close);
      return close;
    };
    const sessions = await Promise.all([connected(), connected()]);
    await service.revokeReceiverInvite(inviteId);
    expect(await service.invites.pendingMailboxRevokes(mailbox)).toEqual([[mailbox, digest]]);
    expect(await service.invites.pendingMailboxRevokes('other-mailbox')).toEqual([]);
    await service.invites.clearMailboxRevoke(mailbox, digest);
    expect(await service.invites.pendingMailboxRevokes(mailbox)).toEqual([]);
    for (const close of sessions) expect(close).toHaveBeenCalledOnce();
    await expect(service.answerHostedInvite(direct, mailbox, pairing)).rejects.toThrow();
    await expect(service.answerLanInvite(code)).rejects.toThrow();
    expect(relay).toHaveBeenCalledOnce();
  } finally { service.close(); db.close(); }
});

test.each([{ urls: ['stun:configured.example:3478', 'stuns:secure.example:5349'] }, { urls: [] }])('hosted STUN settings are independent of LAN ICE ($urls)', async ({ urls }) => {
  const [host, phone] = await Promise.all([generateIdentity(), generateIdentity()]);
  const db = await openHostDb(`svc-${counter++}`);
  const mailbox = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';
  const attempt = '9c898756-720f-43c6-a4ad-24136e7e6e1c';
  const inviteId = 'fixture-receiver-invite';
  const makePeer = vi.fn(() => fakePeer() as unknown as RTCPeerConnection);
  const lanConfig = { iceServers: [] };
  const service = new HostService({ db, identity: host, command: async () => ({}), hostedStunUrls: urls,
    peer: { rtcConfig: lanConfig, createPeer: makePeer, timeoutMs: 5 } });
  service.setEnabled(true);
  try {
    await service.invites.add({ id: inviteId, label: 'Receiver', role: 'listener', expires: null,
      boundAccess: true, routes: { lan: true, mailbox } });
    const encode = (binding: string) => encodePairOffer(phone, { hostKey: host.publicKey, name: 'Phone', inviteId: binding,
      offer: { type: 'offer', sdp: sdpWith(1) } });
    await service.answerLanInvite(await encode(inviteId));
    expect(makePeer).toHaveBeenLastCalledWith(lanConfig);

    const bypassRelay = vi.fn(async () => undefined);
    const code = await encode(await hostedPairingId(inviteId, mailbox, attempt, false));
    await service.answerHostedInvite(code, mailbox, { attempt, inviteId, useRelay: false, signal: new AbortController().signal,
      active: async () => true, publish: async () => true, answered: async () => true, relay: bypassRelay });
    expect(makePeer).toHaveBeenLastCalledWith({ iceServers: urls.map((url) => ({ urls: url })) });
    expect(bypassRelay).not.toHaveBeenCalled();
    expect(() => new HostService({ db, identity: host, command: async () => ({}), hostedStunUrls: ['turn:relay.example:3478'] }))
      .toThrow('Hosted ICE URLs must use STUN.');
  } finally { service.close(); db.close(); }
});

test('simultaneous LAN and hosted offers share one use and a guest deadline, even when the key never expires', async () => {
  const [host, lan, hosted] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const db = await openHostDb(`svc-${counter++}`);
  const mailbox = 'd8d27bc0-9111-453d-bd6e-5811be586828';
  const attempt = 'be73fabe-fac6-4d33-8bc5-5ac2400c1b28';
  const id = 'one-use-fixture-id';
  let now = 1_000_000;
  const service = new HostService({ db, identity: host, now: () => now, command: vi.fn(async () => ({})),
    peer: { createPeer: () => fakePeer() as unknown as RTCPeerConnection, timeoutMs: 5 } });
  const pairing = { inviteId: id, attempt, signal: new AbortController().signal, active: async () => true,
    publish: async () => true, answered: async () => true, useRelay: false };
  const encode = (device: Identity, binding: string) => encodePairOffer(device, {
    hostKey: host.publicKey, name: 'Device', inviteId: binding, offer: { type: 'offer', sdp: sdpWith(1) },
  });
  service.setEnabled(true);
  try {
    await service.invites.add({ id, role: 'listener', label: 'Guest', expires: null, guestSeconds: 60, boundAccess: true, routes: { lan: true, mailbox } });
    const [localOffer, hostedOffer] = await Promise.all([encode(lan, id), encode(hosted, await hostedPairingId(id, mailbox, attempt, false))]);
    const connect = [() => service.answerLanInvite(localOffer), () => service.answerHostedInvite(hostedOffer, mailbox, pairing)];
    const results = await Promise.allSettled(connect.map((answer) => answer()));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const [winner] = await service.members.list();
    expect(winner.expiresAt).toBe(now + 60_000);
    expect((await service.invites.get(id))?.useCount).toBe(1);
    const reconnect = connect[results.findIndex(({ status }) => status === 'fulfilled')];
    now += 60_000;
    await expect(reconnect()).rejects.toThrow(/expired/);
    expect((await service.invites.get(id))?.useCount).toBe(1);
  } finally { service.close(); db.close(); }
});

async function signaled(role: BuiltinRoleId | undefined, sharing = true, relay?: Parameters<HostService['serveSignaling']>[2]) {
  const [hostId, clientId] = await Promise.all([generateIdentity(), generateIdentity()]);
  const service = new HostService({ identity: hostId, db: await openHostDb(`svc-${counter++}`), command: vi.fn(async () => ({})), peer: { createPeer: () => fakePeer() as unknown as RTCPeerConnection, timeoutMs: 20 } });
  service.setEnabled(sharing);
  let handler!: Parameters<SignalingAdapter['listen']>[0];
  const adapter: SignalingAdapter = { offer: async () => { throw new Error('host only'); }, listen: (next) => { handler = next; return () => {}; } };
  const lookup = vi.fn(async () => role ? [{ clientKey: clientId.publicKey, userId: 'u1', role }] : []);
  const stop = service.serveSignaling(adapter, lookup, relay);
  return { service, clientId, handler, lookup, stop, offer: { type: 'offer', sdp: sdpWith(1) } as SignalDescription };
}

test('internet signaling: a member of the account directory is answered and added with the directory role', async () => {
  const { service, clientId, handler, offer } = await signaled('operator');
  const answer = await handler(offer, { clientKey: clientId.publicKey, name: 'Phone' });
  expect(answer.type).toBe('answer');
  expect(await service.members.get(clientId.publicKey)).toMatchObject({ role: 'operator', name: 'Phone' });
});

test('internet signaling withholds the answer if the directory revokes access during ICE gathering', async () => {
  const { service, clientId, handler, offer, lookup, stop } = await signaled('listener');
  lookup.mockResolvedValueOnce([{ clientKey: clientId.publicKey, userId: 'u1', role: 'listener' }]).mockResolvedValueOnce([]);
  try {
    await expect(handler(offer, { clientKey: clientId.publicKey, name: 'Phone', userId: 'u1' })).rejects.toThrow('Access ended.');
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally { stop(); service.close(); }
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

test('internet signaling checks the signed sender and matching directory entry before asking for TURN', async () => {
  const relay = vi.fn(async () => undefined);
  const { service, clientId, handler, offer, stop } = await signaled('listener', true, relay);
  const from = { clientKey: clientId.publicKey, name: 'Phone' };
  await expect(handler(offer)).rejects.toThrow(/not signed/);
  await expect(handler(offer, { ...from, userId: 'invite:unrelated-grant' })).rejects.toThrow(/not a member/);
  expect(relay).not.toHaveBeenCalled();
  await handler(offer, { ...from, userId: 'u1' });
  expect(relay).toHaveBeenCalledExactlyOnceWith({ clientKey: clientId.publicKey, userId: 'u1', role: 'listener' }, expect.any(AbortSignal));
  stop();
  service.setEnabled(false);
});
