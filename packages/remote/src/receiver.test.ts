// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { ClientConnection, type Health } from './client';
import { openHostDb } from './host-db';
import { HostConnection } from './host';
import { HostService } from './host-service';
import { generateIdentity } from './identity';
import { ControlLock } from './lock';
import { builtinRoles, mayChooseReceiver } from './permissions';
import { decodeHostMessage, encodeMessage, envelope, type ReceiverEntry } from './protocol';
import { linkPair } from './testing';

test('radio labels follow the selected receiver in snapshots, get and event history and stay out of audio mode', async () => {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const db = await openHostDb('scoped-radio-names');
  const call = { type: 'call', seq: 0, slots: [{ slot: 0, state: 2, src_id: 42, tg_id: 100, enc: false, radio_scope: 'System A' }] };
  const row = { source_id: 42, target_id: 100, radio_scope: 'System A' };
  const service = new HostService({ db, identity, snapshot: () => [['call', call]],
    command: async () => ({ what: 'call', data: call }), history: async () => ({ items: [row] }),
    radioNames: (receiver) => (scope, id) => scope === 'System A' && id === 42 ? `${receiver} unit` : undefined });
  service.setReceiver({ id: 'spare', name: 'Spare', input: 'iq', up: true });
  service.setEnabled(true);
  const { host, client } = linkPair();
  try {
    await service.members.put({ clientKey: device.publicKey, name: 'Owner', role: 'owner' });
    service.attach(host, device.publicKey);
    const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
    const snapshots: unknown[] = [];
    connection.onLive(({ topic, data }) => { if (topic === 'call') snapshots.push(data.slots); });
    await connection.connect();
    await connection.chooseReceiver('spare');
    expect(snapshots).toEqual([[{ slot: 0, state: 2, src_id: 42, tg_id: 100, enc: false, src_label: 'main unit' }],
      [{ slot: 0, state: 2, src_id: 42, tg_id: 100, enc: false, src_label: 'spare unit' }]]);
    expect(JSON.stringify(await connection.request('get', { what: 'call' }))).toContain('spare unit');
    expect((await connection.history('events')).items).toEqual([{ source_id: 42, target_id: 100, src_label: 'spare unit' }]);
    connection.setMode('audio');
    await expect(connection.request('get', { what: 'call' })).rejects.toMatchObject({ code: 'denied' });
    await expect(connection.history('events')).rejects.toMatchObject({ code: 'denied' });
    expect(host.reliable.sent.join('\n')).not.toContain('System A');
  } finally { service.setEnabled(false); db.close(); }
});

test('the encrypted-call indicator is per receiver: a client on receiver B never learns of encrypted activity on receiver A', async () => {
  const [identity, one, two] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const db = await openHostDb('encrypted-indicator-receivers');
  const encrypted = (seq: number) => ({ type: 'call', seq, slots: [{ slot: 0, state: 2, tg_id: 100, kind: 2, enc: true, decryptable: true, algid: 37, kid: 9 }] });
  const service = new HostService({ db, identity, command: async () => ({}) });
  service.setReceiver({ id: 'spare', name: 'Spare', input: 'iq', up: true });
  service.setEnabled(true);
  const seen = { main: [] as Record<string, unknown>[], spare: [] as Record<string, unknown>[] };
  const connections: ClientConnection[] = [];
  try {
    // A Listener that may also switch receivers; it holds no Encryption metadata.
    await service.roles.put('switcher', { name: 'Switcher', permissions: ['live.view', 'audio.listen', 'control.session'] });
    for (const [device, where] of [[one, 'main'], [two, 'spare']] as const) {
      const { host, client } = linkPair();
      await service.members.put({ clientKey: device.publicKey, name: where, role: 'switcher' });
      service.attach(host, device.publicKey);
      const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
      connection.onLive(({ topic, data }) => { if (topic === 'call') seen[where].push(data); });
      await connection.connect();
      if (where === 'spare') await connection.chooseReceiver('spare');
      connections.push(connection);
    }
    seen.main.length = 0;
    seen.spare.length = 0;
    service.publish('call', encrypted(1), 'main');
    await vi.waitFor(() => expect(seen.main).toHaveLength(1));
    expect(seen.main[0]).toMatchObject({ encrypted: 1, decrypted: 0 });
    // The client on B received nothing at all for A's call, so no count either.
    expect(seen.spare).toEqual([]);
    service.publish('call', { type: 'call', seq: 2, slots: [] }, 'spare');
    await vi.waitFor(() => expect(seen.spare).toHaveLength(1));
    expect(seen.spare[0]).not.toHaveProperty('encrypted');
    service.publish('call', encrypted(3), 'spare');
    await vi.waitFor(() => expect(seen.spare).toHaveLength(2));
    expect(seen.spare[1]).toMatchObject({ encrypted: 1 });
    expect(seen.main).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toMatch(/algid|kid|enc_alg|enc_kid|\"tg_id\"/);
  } finally { service.setEnabled(false); db.close(); }
});

test('a health frame carries receiver state without exposing USB errors', () => {
  const health = { ...envelope('health'), receiver: { id: 'main', name: 'Main receiver' }, input: 'iq', up: true, lastDecodeAgoMs: 250 } as const;
  expect(decodeHostMessage(encodeMessage(health))).toEqual({ ok: true, message: health });
  expect(decodeHostMessage(JSON.stringify({ ...health, lastDecodeAgoMs: -1 }))).toMatchObject({ ok: false });
  expect(decodeHostMessage(JSON.stringify({ ...health, input: 'file.mp3' }))).toMatchObject({ ok: false });
  expect(decodeHostMessage(JSON.stringify({ ...health, token: 'bad' }))).toMatchObject({ ok: false });
  expect(decodeHostMessage(JSON.stringify({ ...health, input: 'rtl-sdr', up: false, recovery: 'retrying' }))).toMatchObject({ ok: true });
  expect(decodeHostMessage(JSON.stringify({ ...health, recovery: 'USB serial is ABC' }))).toMatchObject({ ok: false });
});

test('extended decoder state is opt-in and the existing role, current target and held lock gate writes', async () => {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const { host, client } = linkPair();
  const lock = new ControlLock();
  const execute = vi.fn(async () => ({ status: 'configured' }));
  const session = new HostConnection({ link: host, identity, authorize: () => builtinRoles.owner, lock, execute });
  const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
  const health = { name: 'Main', up: false, input: 'none', controls: { session: {
    armed: true, busy: false, idle: true, iq: true, mode: 'dmr', modes: ['dmr', 'p25-phase1'], simultaneous: { enabled: false, active: false },
  } } } as const;
  const target = { receiver: 'main', selection: 0 };
  const lastHealth = () => host.reliable.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'health').at(-1);
  try {
    await connection.connect();
    session.publishHealth({ ...health, controls: { session: { ...health.controls.session, modes: [...health.controls.session.modes] } } });
    expect(lastHealth().controls.session).toEqual({ armed: true, busy: false, iq: true, mode: 'dmr' });
    await connection.request('receiver.watch_controls', undefined, undefined, target);
    expect(lastHealth().controls.session).toMatchObject({ idle: true, modes: ['dmr', 'p25-phase1'], simultaneous: { enabled: false, active: false } });
    await expect(connection.request('session.set_mode', { mode: 'dmr', idleOnly: true }, undefined, target)).rejects.toMatchObject({ code: 'locked' });
    await expect(connection.request('session.set_simultaneous', { enabled: true }, undefined, target)).rejects.toMatchObject({ code: 'locked' });
    await connection.lock('request', undefined, target);
    await expect(connection.request('session.set_simultaneous', { enabled: true }, undefined, { ...target, selection: 1 })).rejects.toMatchObject({ code: 'denied' });
    await expect(connection.request('session.set_simultaneous', { enabled: 1 }, undefined, target)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(connection.request('session.set_simultaneous', { enabled: true }, undefined, target)).resolves.toEqual({ status: 'configured' });
    expect(execute).toHaveBeenCalledTimes(1);
    session.updateRole(builtinRoles.operator);
    session.publishHealth({ ...health, controls: { session: { ...health.controls.session, modes: [...health.controls.session.modes] } } });
    expect(lastHealth().controls?.session).toBeUndefined();
    await expect(connection.request('session.set_simultaneous', { enabled: false }, undefined, target)).rejects.toMatchObject({ code: 'denied' });
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { session.close(); }
});

test('stale control and lock targets cannot act on a fallback receiver or an earlier visit to the same receiver', async () => {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const { host, client } = linkPair();
  const main: ReceiverEntry = { id: 'main', name: 'Main', input: 'iq', up: true };
  const spare = { ...main, id: 'spare', name: 'Spare' };
  let receivers = [main, spare];
  const mainLock = new ControlLock();
  const spareLock = new ControlLock();
  const execute = vi.fn(async () => ({ status: 'started' }));
  const session = new HostConnection({ link: host, identity, authorize: () => builtinRoles.owner, execute,
    receivers: { defaultId: main.id, list: () => receivers }, lockFor: (id) => id === 'main' ? mainLock : spareLock });
  const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
  try {
    await connection.connect();
    await connection.chooseReceiver('spare');
    const old = { receiver: 'spare', selection: 1 };
    await connection.chooseReceiver('main');
    await connection.chooseReceiver('spare');
    await expect(connection.request('session.start', undefined, undefined, old)).rejects.toMatchObject({ code: 'denied' });
    await expect(connection.request('session.start')).resolves.toEqual({ status: 'started' });
    expect(execute).toHaveBeenCalledWith('session.start', undefined, expect.objectContaining({ receiver: 'spare' }));
    receivers = [main];
    session.recheckReceiver();
    const removed = { receiver: 'spare', selection: 3 };
    await expect(connection.request('rtl_set_freq', { value: 390_000_000 }, undefined, removed)).rejects.toMatchObject({ code: 'denied' });
    await expect(connection.lock('takeover', undefined, removed)).rejects.toMatchObject({ code: 'denied' });
    client.reliable.send(encodeMessage({ ...envelope('request'), id: 'old', command: 'quit' }));
    await Promise.resolve();
    expect(JSON.parse(host.reliable.sent.at(-1)!)).toMatchObject({ id: 'old', ok: false, error: { code: 'denied' } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(mainLock.snapshot().holder).toBeUndefined();
  } finally { session.close(); }
});

test('an asynchronous session action loses its grant when the controller releases and reacquires it or disconnects', async () => {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const { host, client } = linkPair();
  const lock = new ControlLock();
  let stillAllowed: (() => boolean) | undefined;
  const session = new HostConnection({ link: host, identity, authorize: () => builtinRoles.owner, lock,
    execute: async (_name, _params, context) => { stillAllowed = context.stillAllowed; } });
  const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
  try {
    await connection.connect();
    const target = { receiver: 'main', selection: 0 };
    await connection.request('session.start', undefined, undefined, target);
    expect(stillAllowed?.()).toBe(true);
    await connection.lock('release');
    await connection.lock('request');
    expect(stillAllowed?.()).toBe(false);
    await connection.request('session.set_mode', { mode: 'auto' }, undefined, target);
    expect(stillAllowed?.()).toBe(true);
    connection.close();
    await Promise.resolve();
    expect(stillAllowed?.()).toBe(false);
  } finally { session.close(); }
});

test('only control.session can choose another receiver, and an allowlist can narrow that permission', () => {
  expect(mayChooseReceiver(builtinRoles.listener, 'main', 'main')).toBe(true);
  expect(mayChooseReceiver({ ...builtinRoles.listener, receivers: ['spare'] }, 'spare', 'main')).toBe(false);
  expect(mayChooseReceiver(builtinRoles.operator, 'spare', 'main')).toBe(false);
  expect(mayChooseReceiver(builtinRoles.owner, 'spare', 'main')).toBe(true);
  expect(mayChooseReceiver({ ...builtinRoles.owner, receivers: [] }, 'spare', 'main')).toBe(false);
});

test('spectrum is accepted only for the announced selection, including after switching away and back', async () => {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const { host, client } = linkPair();
  const main: ReceiverEntry = { id: 'main', name: 'Main', input: 'iq', up: true };
  const spare = { ...main, id: 'spare', name: 'Spare' };
  let receivers = [main];
  const session = new HostConnection({ link: host, identity, authorize: () => builtinRoles.owner, execute: async () => ({}),
    receivers: { defaultId: main.id, list: () => receivers } });
  const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
  const received: number[] = [];
  connection.onSpectrum(({ seq }) => received.push(seq));
  const publish = (seq: number) => expect(session.publishSpectrum({ kind: 'spectrum', seq, bins: 'AAAA' })).toBe(true);
  try {
    await connection.connect();
    publish(0);
    await Promise.resolve();
    expect(received).toEqual([0]); // The original single-receiver envelope still works.
    const legacy = host.spectrum.sent.at(-1)!;
    expect(JSON.parse(legacy)).not.toHaveProperty('selection');

    receivers = [main, spare];
    session.recheckReceiver();
    publish(1);
    await Promise.resolve();
    const firstMain = host.spectrum.sent.at(-1)!;
    await connection.chooseReceiver('spare');
    publish(2);
    await Promise.resolve();
    const firstSpare = host.spectrum.sent.at(-1)!;
    client.spectrum.deliver(firstMain);
    await connection.chooseReceiver('main');
    client.spectrum.deliver(legacy);
    client.spectrum.deliver(firstMain);
    client.spectrum.deliver(firstSpare);
    publish(3);
    await Promise.resolve();
    expect(received).toEqual([0, 1, 2, 3]);

    await connection.chooseReceiver('spare');
    publish(4);
    await Promise.resolve();
    const oldSpare = host.spectrum.sent.at(-1)!;
    receivers = [main];
    session.recheckReceiver();
    await Promise.resolve();
    client.spectrum.deliver(oldSpare);
    client.spectrum.deliver(firstMain);
    publish(5);
    await Promise.resolve();
    expect(received).toEqual([0, 1, 2, 3, 4, 5]);
  } finally { session.close(); }
});

test('constellation and eye frames are accepted only for the announced selection', async () => {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const { host, client } = linkPair();
  const main: ReceiverEntry = { id: 'main', name: 'Main', input: 'iq', up: true };
  const spare = { ...main, id: 'spare', name: 'Spare' };
  const session = new HostConnection({ link: host, identity, authorize: () => builtinRoles.owner, execute: async () => ({}),
    receivers: { defaultId: main.id, list: () => [main, spare] } });
  const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
  const received: string[] = [];
  connection.onSpectrum(({ kind, seq }) => received.push(`${kind}:${seq}`));
  try {
    await connection.connect();
    session.recheckReceiver();
    expect(session.publishSpectrum({ kind: 'constellation', seq: 10, bins: 'AAAA' })).toBe(true);
    await Promise.resolve();
    const stale = host.spectrum.sent.at(-1)!;
    await connection.chooseReceiver('spare');
    client.spectrum.deliver(stale);
    expect(session.publishSpectrum({ kind: 'eye', seq: 11, bins: 'AAAA', samplesPerSymbol: 8 })).toBe(true);
    await Promise.resolve();
    const spareEye = host.spectrum.sent.at(-1)!;
    await connection.chooseReceiver('main');
    client.spectrum.deliver(spareEye);
    client.spectrum.deliver(stale);
    expect(session.publishSpectrum({ kind: 'constellation', seq: 12, bins: 'AAAA' })).toBe(true);
    await Promise.resolve();
    expect(received).toEqual(['constellation:10', 'eye:11', 'constellation:12']);
  } finally { session.close(); }
});

test('health and telemetry follow the selected receiver, locks are independent, and revoking selection moves the client back', async () => {
  const [identity, owner, listener] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  let now = 5000;
  const db = await openHostDb('host-receiver-test');
  let finishHistory: (page: { items: unknown[] }) => void = () => {};
  const pendingHistory = new Promise<{ items: unknown[] }>((resolve) => { finishHistory = resolve; });
  const service = new HostService({ db, identity, command: async () => ({}), history: () => pendingHistory, now: () => now });
  service.setReceiver({ id: 'spare', name: 'Spare', input: 'iq', up: true });
  service.setEnabled(true);
  async function connect(device: typeof owner, role: 'owner' | 'listener') {
    await service.members.put({ clientKey: device.publicKey, name: role, role });
    const { host, client } = linkPair();
    const attached = service.attach(host, device.publicKey)!;
    const connection = new ClientConnection({ link: client, identity: device, pinnedHostKey: identity.publicKey });
    const health: Health[] = [];
    const telemetry: string[] = [];
    connection.onHealth((frame) => health.push(frame));
    connection.onLive(({ topic }) => telemetry.push(topic));
    expect(attached.publishHealth({ name: 'Main', input: 'none', up: false })).toBe(false);
    await connection.connect();
    return { connection, health, telemetry };
  }
  try {
    const desk = await connect(owner, 'owner');
    const feed = await connect(listener, 'listener');
    await expect(feed.connection.chooseReceiver('spare')).rejects.toMatchObject({ code: 'denied' });
    await expect(desk.connection.chooseReceiver('missing')).rejects.toMatchObject({ code: 'denied' });
    expect(await desk.connection.lock('request')).toBe('held');
    await desk.connection.chooseReceiver('spare');
    expect(service.lock.snapshot().holder).toBeUndefined();
    service.lock.takeOver(service.hostKey, 'Host');
    expect(await desk.connection.lock('request')).toBe('held');
    expect(service.lockOf('spare').snapshot().holder?.clientKey).toBe(owner.publicKey);
    service.noteDecode('spare');
    now += 750;
    service.setThrottled(true);
    service.publish('status', { type: 'status', seq: 1, synctype: 1 }, 'spare');
    await Promise.resolve();
    expect(desk.health.at(-1)).toMatchObject({ receiver: { id: 'spare' }, input: 'iq', up: true, lastDecodeAgoMs: 750, throttled: true });
    expect(feed.health.at(-1)).toMatchObject({ receiver: { id: 'main' }, input: 'none', up: false });
    expect(desk.telemetry).toEqual(['status']);
    expect(feed.telemetry).toEqual([]);
    service.receiverState('spare', { up: false, input: 'rtl-sdr', recovery: 'retrying', resetDecode: true });
    await Promise.resolve();
    expect(desk.health.at(-1)).toMatchObject({ receiver: { id: 'spare' }, up: false, input: 'rtl-sdr', recovery: 'retrying' });
    expect(desk.health.at(-1)).not.toHaveProperty('lastDecodeAgoMs');
    expect(feed.health.at(-1)).not.toHaveProperty('recovery');
    service.receiverState('spare', { up: true, recovery: null });
    await Promise.resolve();
    expect(desk.health.at(-1)).toMatchObject({ receiver: { id: 'spare' }, up: true });
    expect(desk.health.at(-1)).not.toHaveProperty('recovery');
    const history = expect(desk.connection.history('events')).rejects.toMatchObject({ code: 'denied' });
    await desk.connection.chooseReceiver('main');
    await desk.connection.chooseReceiver('spare');
    finishHistory({ items: [{ target_id: 100 }] });
    await history;
    expect(await desk.connection.lock('request')).toBe('held');
    await service.setRole(owner.publicKey, 'listener');
    expect(desk.health.at(-1)?.receiver.id).toBe('main');
    expect(service.lockOf('spare').snapshot().holder).toBeUndefined();
    await expect(desk.connection.chooseReceiver('spare')).rejects.toMatchObject({ code: 'denied' });
  } finally {
    service.close();
    db.close();
  }
});
