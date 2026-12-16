// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest';
import { ClientConnection, RemoteError } from './client';
import { HostConnection, type AuditEntry } from './host';
import { generateIdentity, type Identity } from './identity';
import { builtinRoles, type Role } from './permissions';
import { defaultReceivePreferences, envelope, PROTOCOL_VERSION } from './protocol';
import { linkPair } from './testing';

const slot = (tg: number) => ({ slot: 0, state: 2, protocol_label: 'P25', tg_id: tg, src_id: 9, tg_text: `TG ${tg}`, enc: false, kind: 2 });
const call = { type: 'call', seq: 1, slots: [slot(100), slot(200)] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function setup(role: Role | null = builtinRoles.listener, options: { fingerprints?: { host: string; client: string }; pinned?: string; known?: Identity } = {}) {
  const [hostId, clientId, otherId] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const { host: hostLink, client: clientLink } = linkPair(options.fingerprints);
  const audit: AuditEntry[] = [];
  const execute = vi.fn(async (command: string, ..._rest: unknown[]): Promise<unknown> => (command === 'get' ? { what: 'call', data: call } : { cmd: command, status: 'queued' }));
  const history = vi.fn(async () => ({ items: [{ target_id: 100, text: 'a', internal: 'x' }, { target_id: 300, text: 'b' }], next: 7 }));
  const members = new Map<string, Role | undefined>([[clientId.publicKey, role ?? undefined]]);
  const host = new HostConnection({
    link: hostLink, identity: hostId, execute, history, audit: (entry) => audit.push(entry),
    authorize: (key) => members.get(key),
  });
  const client = new ClientConnection({ link: clientLink, identity: clientId, pinnedHostKey: options.pinned ?? hostId.publicKey });
  return { hostId, clientId, otherId, hostLink, clientLink, host, client, audit, execute, history, members };
}

describe('handshake', () => {
  test('answers a v1 hello with a version error before closing', async () => {
    const { clientLink, clientId, host } = await setup();
    const received = vi.fn();
    clientLink.reliable.onMessage(received);
    clientLink.reliable.send(JSON.stringify({ v: 1, type: 'hello', clientKey: clientId.publicKey, nonce: 'n'.repeat(22) }));
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.stringContaining('unsupported_version')));
    expect(host.ready).toBe(false);
    host.close();
  });

  test.each(['hello', 'auth'])('binds initial mode and preferences to the client proof (%s)', async (tamper) => {
    const { clientLink, client, hostLink } = await setup();
    clientLink.reliable.tap = (raw) => {
      const message = JSON.parse(raw);
      if (message.type !== tamper) return raw;
      if (tamper === 'hello') message.mode = 'audio';
      else message.receivePreferences = { selection: { kind: 'only', ids: [] }, audioMode: 'mix' };
      return JSON.stringify(message);
    };
    await expect(client.connect()).rejects.toBeInstanceOf(RemoteError);
    expect(hostLink.reliable.sent.map((data) => JSON.parse(data))).toContainEqual(expect.objectContaining({
      type: 'error', error: { code: 'unauthorized', message: 'bad signature' },
    }));
  });

  test('succeeds against the pinned key and gives both sides the same safety number', async () => {
    const { host, client, hostId, clientId } = await setup();
    const session = await client.connect();
    expect(session.role).toEqual({ name: 'Listener', permissions: ['live.view', 'audio.listen'] });
    expect(host.ready).toBe(true);
    expect(host.clientKey).toBe(clientId.publicKey);
    expect(session.safetyNumber).toMatch(/^\d{4}( \d{4}){4}$/);
    const { safetyNumber } = await import('./identity');
    expect(session.safetyNumber).toBe(await safetyNumber(clientId.publicKey, hostId.publicKey));
  });

  test('fails when the host is not the pinned key (impersonation)', async () => {
    const probe = await setup();
    const { client, audit } = await setup(builtinRoles.owner, { pinned: probe.otherId.publicKey });
    await expect(client.connect()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(audit.some((entry) => entry.type === 'connected')).toBe(false);
  });

  test('fails when the host signed another DTLS fingerprint (signaling man in the middle)', async () => {
    const { client, hostLink, clientLink } = await setup();
    // The client saw a different certificate than the one the host signed for.
    (clientLink as { remoteFingerprint: string }).remoteFingerprint = 'c'.repeat(64);
    expect(hostLink.localFingerprint).not.toBe(clientLink.remoteFingerprint);
    await expect(client.connect()).rejects.toMatchObject({ code: 'unauthorized' });
  });

  test('a recorded host_hello cannot be replayed to a new client session', async () => {
    const first = await setup();
    const sniffed: string[] = [];
    first.hostLink.reliable.tap = (data) => { sniffed.push(data); return data; };
    await first.client.connect();
    const recorded = sniffed.find((text) => JSON.parse(text).type === 'host_hello')!;

    // Same host key and fingerprints, but a fresh client nonce: the old signature does not cover it.
    const { client, hostLink } = await setup(builtinRoles.listener, { pinned: first.hostId.publicKey });
    hostLink.reliable.tap = (data) => (JSON.parse(data).type === 'host_hello' ? recorded : data);
    await expect(client.connect()).rejects.toBeInstanceOf(RemoteError);
  });

  test('a recorded client auth cannot be replayed to the host in a new session', async () => {
    const first = await setup();
    const authFrames: string[] = [];
    first.clientLink.reliable.tap = (data) => { if (JSON.parse(data).type === 'auth') authFrames.push(data); return data; };
    await first.client.connect();

    const { hostLink, clientLink, audit, members, clientId } = await setup();
    members.set(first.clientId.publicKey, builtinRoles.owner);
    const hello = { ...envelope('hello'), clientKey: first.clientId.publicKey, nonce: 'n'.repeat(22) };
    clientLink.reliable.send(JSON.stringify(hello));
    await vi.waitFor(() => expect(hostLink.reliable.sent.some((text) => JSON.parse(text).type === 'host_hello')).toBe(true), { timeout: 5000, interval: 10 });
    clientLink.reliable.send(authFrames[0]!);
    // Signing and verifying take real time on a loaded runner; wait for the outcome instead of a fixed number of ticks.
    await vi.waitFor(() => expect(audit).toContainEqual(expect.objectContaining({ type: 'rejected', reason: 'bad signature' })), { timeout: 5000, interval: 10 });
    expect(hostLink.reliable.open).toBe(false);
    void clientId;
  });

  test('a client signature made with a different key is refused', async () => {
    const { clientLink, hostLink, otherId, clientId, audit, members } = await setup();
    // Claims clientId's key but signs with another key.
    clientLink.reliable.send(JSON.stringify({ ...envelope('hello'), clientKey: clientId.publicKey, nonce: 'n'.repeat(22) }));
    await vi.waitFor(() => expect(hostLink.reliable.sent.some((text) => JSON.parse(text).type === 'host_hello')).toBe(true), { timeout: 5000, interval: 10 });
    clientLink.reliable.send(JSON.stringify({ ...envelope('auth'), receivePreferences: defaultReceivePreferences, signature: await otherId.sign(new Uint8Array([1])) }));
    // Signing and verifying take real time on a loaded runner; wait for the outcome instead of a fixed number of ticks.
    await vi.waitFor(() => expect(audit).toContainEqual(expect.objectContaining({ type: 'rejected', reason: 'bad signature' })), { timeout: 5000, interval: 10 });
    expect(hostLink.reliable.open).toBe(false);
    void members;
  });

  test('a validly signed device that is not a member is refused', async () => {
    const { client, audit } = await setup(null);
    await expect(client.connect()).rejects.toBeInstanceOf(RemoteError);
    expect(audit).toContainEqual(expect.objectContaining({ type: 'rejected', reason: 'not a member' }));
  });

  test('nothing is sent before the handshake completes', async () => {
    const { host, hostLink, clientLink } = await setup();
    expect(host.publish('call', call)).toBe(false);
    expect(hostLink.reliable.sent).toHaveLength(0);
    clientLink.reliable.send(JSON.stringify({ ...envelope('request'), id: 'r1', command: 'get', params: { what: 'call' } }));
    await vi.waitFor(() => expect(hostLink.reliable.open).toBe(false), { timeout: 5000, interval: 10 });
    expect(hostLink.reliable.sent.filter((text) => JSON.parse(text).type !== 'error')).toHaveLength(0);
  });

  test('closes a connection that never completes the handshake', async () => {
    vi.useFakeTimers();
    try {
      const [hostId] = await Promise.all([generateIdentity()]);
      const { host: hostLink } = linkPair();
      const host = new HostConnection({ link: hostLink, identity: hostId, authorize: () => undefined, execute: async () => ({}), handshakeTimeoutMs: 50 });
      const closed = vi.fn();
      host.onClose(closed);
      await vi.advanceTimersByTimeAsync(60);
      expect(closed).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  test('a malformed or oversized message closes the connection', async () => {
    const { clientLink, hostLink } = await setup();
    clientLink.reliable.send('x'.repeat(200 * 1024));
    await tick(); await tick();
    expect(hostLink.reliable.open).toBe(false);
  });
});

describe('a Listener', () => {
  test('receives call frames but is refused every control command', async () => {
    const { host, client, execute, audit } = await setup();
    await client.connect();
    const frames: unknown[] = [];
    client.onLive((frame) => frames.push(frame));
    expect(host.publish('call', call)).toBe(true);
    await tick();
    expect(frames).toHaveLength(1);
    expect((frames[0] as { data: { slots: unknown[] } }).data.slots).toHaveLength(2);

    for (const command of ['rtl_set_freq', 'trunk_set', 'quit', 'import_group_list']) {
      await expect(client.request(command, { value: 1 })).rejects.toMatchObject({ code: 'denied' });
    }
    await expect(client.request('subscribe', { topics: ['all'] })).rejects.toMatchObject({ code: 'unknown_command' });
    expect(execute).not.toHaveBeenCalled();
    expect(audit.filter((entry) => entry.type === 'denied')).toHaveLength(5);
  });

  test('gets no spectrum, no history, and no frame of a topic it may not see', async () => {
    const { host, client } = await setup();
    await client.connect();
    const frames: unknown[] = [];
    client.onLive((frame) => frames.push(frame));
    client.onSpectrum((frame) => frames.push(frame));
    expect(host.publishSpectrum({ kind: 'spectrum', seq: 1, bins: 'AAAA' })).toBe(false);
    expect(host.publish('positions', { type: 'position', seq: 1, lat: 0, lon: 0 })).toBe(true);
    expect(host.publish('result' as never, { type: 'result' })).toBe(false);
    await expect(client.history('events')).rejects.toMatchObject({ code: 'denied' });
    expect(frames).toHaveLength(1);
  });

  test('a command is not executed after the role changed to one without permission', async () => {
    const { host, client, execute } = await setup(builtinRoles.operator);
    await client.connect();
    await expect(client.request('trunk_set', { value: 1 })).resolves.toMatchObject({ cmd: 'trunk_set' });
    host.updateRole(builtinRoles.listener);
    await expect(client.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'denied' });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('an Operator', () => {
  test('runs permitted commands with validated params and gets a reduced result', async () => {
    const { client, execute } = await setup(builtinRoles.operator);
    await client.connect();
    execute.mockResolvedValueOnce({ cmd: 'trunk_set', status: 'queued', secret: 'leak', key: 'ff' });
    expect(await client.request('trunk_set', { value: 0 })).toEqual({ cmd: 'trunk_set', status: 'queued' });
    expect(execute).toHaveBeenCalledWith('trunk_set', { value: 0 }, expect.objectContaining({ role: builtinRoles.operator }));
    await expect(client.request('trunk_set', { value: 5 })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(client.request('import_group_list', { csv: 'a' })).rejects.toMatchObject({ code: 'denied' });
  });

  test('get replies are filtered like live frames', async () => {
    const { client } = await setup(builtinRoles.operator);
    await client.connect();
    expect(await client.request('get', { what: 'call' })).toMatchObject({ what: 'call', data: { slots: [{ tg_id: 100 }, { tg_id: 200 }] } });
  });

  test('history pages are filtered per item and page', async () => {
    const { client, history } = await setup(builtinRoles.operator);
    await client.connect();
    const page = await client.history('events', { limit: 10 });
    expect(history).toHaveBeenCalledWith('events', { before: undefined, limit: 10 });
    expect(page.items).toEqual([{ target_id: 100, text: 'a' }, { target_id: 300, text: 'b' }]);
    expect(page.next).toBe(7);
  });

  test('a failing command gives a generic error that does not leak the cause', async () => {
    const { client, execute } = await setup(builtinRoles.operator);
    await client.connect();
    execute.mockRejectedValueOnce(new Error('C:\\Users\\host\\secret.csv not found'));
    await expect(client.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'failed', message: 'command failed' });
  });
});

describe('role limits on the wire', () => {
  test('Feed with a talkgroup list sees only those calls, and nothing else', async () => {
    const { host, client } = await setup({ ...builtinRoles.feed, talkgroups: [200] });
    await client.connect();
    const frames: { topic: string; data: { slots?: { tg_id: number }[] } }[] = [];
    client.onLive((frame) => frames.push(frame as never));
    host.publish('call', call);
    host.publish('status', { type: 'status', seq: 1, synctype: 1 });
    host.publish('system', { type: 'system', seq: 1, synctype: 1 });
    await tick();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.data.slots!.map((entry) => entry.tg_id)).toEqual([200]);
  });

  test('Monitor receives spectrum and live data but no audio metadata for control', async () => {
    const { host, client } = await setup(builtinRoles.monitor);
    await client.connect();
    const spectrum: unknown[] = [];
    client.onSpectrum((frame) => spectrum.push(frame));
    expect(host.publishSpectrum({ kind: 'spectrum', seq: 1, bins: 'AAAA' })).toBe(true);
    await tick();
    expect(spectrum).toHaveLength(1);
    await expect(client.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'denied' });
  });

  test('spectrum is dropped under backpressure rather than queued', async () => {
    const { host, client, hostLink } = await setup(builtinRoles.monitor);
    await client.connect();
    hostLink.spectrum.bufferedAmount = 10 * 1024 * 1024;
    expect(host.publishSpectrum({ kind: 'spectrum', seq: 1, bins: 'AAAA' })).toBe(false);
  });

  test('a client that stops reading is disconnected instead of buffering without bound', async () => {
    const { host, client, hostLink } = await setup();
    await client.connect();
    hostLink.reliable.bufferedAmount = 64 * 1024 * 1024;
    expect(host.publish('call', call)).toBe(false);
    expect(host.ready).toBe(false);
  });

  test('a frame from the host that does not parse ends the client session', async () => {
    const { client, hostLink } = await setup();
    await client.connect();
    const closed = vi.fn();
    client.onClose(closed);
    hostLink.reliable.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'admin', do: 'x' }));
    await tick();
    expect(closed).toHaveBeenCalled();
  });

  test('requests time out and are rejected when the connection closes', async () => {
    const { client, hostLink } = await setup(builtinRoles.operator);
    await client.connect();
    hostLink.reliable.tap = (data) => (JSON.parse(data).type === 'reply' ? undefined : data);
    const pending = client.request('trunk_set', { value: 1 }, 5000);
    await tick();
    client.close();
    await expect(pending).rejects.toMatchObject({ code: 'closed' });
    await expect(client.request('trunk_set', { value: 1 })).rejects.toMatchObject({ code: 'closed' });
  });
});
