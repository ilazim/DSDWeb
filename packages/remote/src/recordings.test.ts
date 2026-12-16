// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from 'vitest';
import { ClientConnection } from './client';
import { HostConnection, type HostOptions } from './host';
import { generateIdentity } from './identity';
import { builtinRoles, type Role } from './permissions';
import { decodeClientMessage } from './protocol';
import { maxRecordingBytes, recordingBufferLimit, recordingChunkBytes, recordingIdleMs, type RecordingMetadata } from './recordings';
import { linkPair } from './testing';

const permitted: Role = { name: 'History', permissions: ['history.recordings', 'control.session'], talkgroups: [100] };
const metadata: RecordingMetadata = { id: 'clear', start: 1, tg_id: 100, enc: false, bytes: 3 };
const wav = new Blob([new Uint8Array([7, 8, 9])]);

async function connect(role = permitted, options: Pick<HostOptions, 'recording' | 'history'> = {}) {
  const [identity, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const links = linkPair();
  const main = { id: 'main', name: 'Main', input: 'none' as const, up: false };
  const host = new HostConnection({
    link: links.host, identity, authorize: () => role, execute: async () => ({}),
    receivers: { defaultId: 'main', list: () => [main, { ...main, id: 'spare' }] },
    ...options,
  });
  const client = new ClientConnection({ link: links.client, identity: device, pinnedHostKey: identity.publicKey });
  await client.connect();
  return { host, client, links };
}

test('recording lists and bytes use the same selected receiver, role, talkgroup, mute and decryption checks', async () => {
  const main = [metadata, { ...metadata, id: 'encrypted', enc: true }, { ...metadata, id: 'other-tg', tg_id: 200 },
    { ...metadata, id: 'private', tg_id: undefined }];
  const spare = [{ ...metadata, id: 'spare' }];
  const entries = (receiver?: string) => receiver === 'main' ? main : spare;
  const recording = vi.fn(async (id: string, receiver: string) => {
    const found = entries(receiver).find((item) => item.id === id);
    if (found) return { metadata: found, file: wav };
  });
  const { host, client } = await connect(builtinRoles.listener, {
    recording, history: async (_kind, _page, receiver) => ({ items: entries(receiver).map((item) => ({ ...item, path: 'private.wav' })) }),
  });
  const access: boolean[] = [];
  client.onRecordingAccess((allowed) => access.push(allowed));
  try {
    expect(await client.watchRecordings()).toBe(false);
    await expect(client.history('recordings')).rejects.toMatchObject({ code: 'denied' });
    await expect(client.fetchRecording('clear')).rejects.toMatchObject({ code: 'denied' });
    expect(recording).not.toHaveBeenCalled();

    host.updateRole(permitted);
    expect((await client.history('recordings')).items).toEqual([metadata]);
    for (const id of ['encrypted', 'other-tg', 'private', 'spare']) {
      await expect(client.fetchRecording(id)).rejects.toMatchObject({ code: 'denied', message: 'Recording unavailable' });
    }
    await expect(client.fetchRecording('../clear')).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await client.fetchRecording('clear').then((file) => file.arrayBuffer())).toEqual(await wav.arrayBuffer());
    host.updateRole({ ...permitted, mutedTalkgroups: [100] });
    expect((await client.history('recordings')).items).toEqual([]);
    await expect(client.fetchRecording('clear')).rejects.toMatchObject({ code: 'denied' });
    host.updateRole({ ...permitted, permissions: [...permitted.permissions, 'audio.decrypted'] });
    expect((await client.history('recordings')).items).toEqual([metadata, { ...metadata, id: 'encrypted', enc: true }]);
    expect(await client.fetchRecording('encrypted').then((file) => file.arrayBuffer())).toEqual(await wav.arrayBuffer());

    await client.chooseReceiver('spare');
    expect((await client.history('recordings')).items).toEqual(spare);
    await expect(client.fetchRecording('clear')).rejects.toMatchObject({ code: 'denied' });
    expect(await client.fetchRecording('spare').then((file) => file.arrayBuffer())).toEqual(await wav.arrayBuffer());
    expect(recording).toHaveBeenLastCalledWith('spare', 'spare');
    host.updateRole(builtinRoles.listener);
    await Promise.resolve();
    expect(access).toEqual([true, true, true, true, false]);
  } finally { host.close(); }
});

test('one sequential chunk per pull; congestion, idle expiry and completion release the transfer', async () => {
  const content = Uint8Array.from({ length: recordingChunkBytes * 2 + 42 }, (_, i) => i % 251);
  const file = new Blob([content]);
  const slice = vi.spyOn(file, 'slice');
  const { client, host, links } = await connect(permitted, { recording: async () => ({ metadata: { ...metadata, bytes: file.size }, file }) });
  const reads: number[] = [];
  links.client.reliable.tap = (data) => {
    const decoded = decodeClientMessage(data);
    if (decoded.ok && decoded.message.type === 'request' && decoded.message.params?.action === 'read') {
      reads.push(Number(decoded.message.params.offset));
    }
    return data;
  };
  const request = (params: Record<string, unknown>) => client.request('history.recording', { transfer: 'test', ...params });
  try {
    await request({ action: 'open', recording: 'clear' });
    expect(slice).not.toHaveBeenCalled();
    await expect(client.fetchRecording('clear')).rejects.toMatchObject({ code: 'busy' });
    await expect(request({ action: 'read', offset: 1 })).rejects.toMatchObject({ code: 'invalid_params' });
    links.host.reliable.bufferedAmount = recordingBufferLimit + 1;
    await expect(request({ action: 'read', offset: 0 })).rejects.toMatchObject({ code: 'busy' });
    expect(slice).not.toHaveBeenCalled();
    links.host.reliable.bufferedAmount = 0;

    vi.useFakeTimers();
    await request({ action: 'open', recording: 'clear' });
    await vi.advanceTimersByTimeAsync(recordingIdleMs);
    await expect(request({ action: 'read', offset: 0 })).rejects.toMatchObject({ code: 'denied' });
    vi.useRealTimers();
    reads.length = 0;
    const received = await client.fetchRecording('clear');
    expect(new Uint8Array(await received.arrayBuffer())).toEqual(content);
    expect(reads).toEqual([0, recordingChunkBytes, recordingChunkBytes * 2]);
    expect(slice.mock.calls).toEqual([[0, recordingChunkBytes], [recordingChunkBytes, recordingChunkBytes * 2], [recordingChunkBytes * 2, file.size]]);
    const frames = links.host.reliable.sent.filter((frame) => JSON.parse(frame).result?.data);
    expect(frames).toHaveLength(3);
    expect(Math.max(...frames.map((frame) => frame.length))).toBeLessThan(33 * 1024);
    await request({ action: 'open', recording: 'clear' });
    await request({ action: 'cancel' });
  } finally { vi.useRealTimers(); host.close(); }
});

test.each(['role', 'receiver', 'cancel', 'close', 'congestion'] as const)('%s interrupts an in-flight read before any bytes are queued', async (change) => {
  let releaseRead!: (buffer: ArrayBuffer) => void;
  let markStarted!: () => void;
  const read = new Promise<ArrayBuffer>((resolve) => { releaseRead = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const chunk = wav.slice();
  vi.spyOn(chunk, 'arrayBuffer').mockImplementation(() => { markStarted(); return read; });
  const file = wav.slice();
  const slice = vi.spyOn(file, 'slice').mockReturnValue(chunk);
  const { client, host, links } = await connect(permitted, { recording: async () => ({ metadata, file }) });
  const abort = new AbortController();
  try {
    const transfer = client.fetchRecording('clear', abort.signal);
    const rejected = expect(transfer).rejects.toMatchObject({ code: change === 'congestion' ? 'busy' : ['close', 'cancel'].includes(change) ? 'closed' : 'denied' });
    await started;
    // A client bypassing the high-level API still cannot pipeline a second read.
    const { transfer: id } = links.client.reliable.sent.map((data) => JSON.parse(data).params).find((p) => p?.action === 'read');
    await expect(client.request('history.recording', { action: 'read', transfer: id, offset: 0 })).rejects.toMatchObject({ code: 'busy' });
    expect(slice).toHaveBeenCalledTimes(1);
    switch (change) {
      case 'role': host.updateRole({ ...permitted, talkgroups: [200] }); break;
      case 'receiver': await client.chooseReceiver('spare'); await client.chooseReceiver('main'); break;
      case 'cancel': abort.abort(); break;
      case 'close': host.close(); break;
      case 'congestion': links.host.reliable.bufferedAmount = recordingBufferLimit + 1; break;
    }
    releaseRead(await wav.arrayBuffer());
    await rejected;
    expect(links.host.reliable.sent.some((frame) => JSON.parse(frame).result?.data)).toBe(false);
  } finally { host.close(); }
});

test('a client rejects oversized or malformed recording replies before retaining a payload', async () => {
  const { client, host, links } = await connect(permitted, { recording: async () => ({ metadata, file: wav }) });
  try {
    links.host.reliable.tap = (data) => {
      const message = JSON.parse(data);
      if (message.result?.bytes) message.result.bytes = maxRecordingBytes + 1;
      return JSON.stringify(message);
    };
    await expect(client.fetchRecording('clear')).rejects.toMatchObject({ code: 'bad_message' });
    links.host.reliable.tap = (data) => {
      const message = JSON.parse(data);
      if (message.result?.data) message.result.data = 'AA';
      return JSON.stringify(message);
    };
    await expect(client.fetchRecording('clear')).rejects.toMatchObject({ code: 'bad_message' });
  } finally { host.close(); }
});

test('changing the role while browsing discards the pending page and its cursor', async () => {
  let finish!: (page: { items: RecordingMetadata[]; next: number }) => void;
  let begin!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  const page = new Promise<{ items: RecordingMetadata[]; next: number }>((resolve) => { finish = resolve; });
  const { host, client } = await connect(permitted, { history: () => { begin(); return page; } });
  try {
    const rejected = expect(client.history('recordings')).rejects.toMatchObject({ code: 'denied' });
    await started;
    host.updateRole({ ...permitted, talkgroups: [200] });
    host.updateRole(permitted);
    finish({ items: [metadata], next: 25 });
    await rejected;
  } finally { host.close(); }
});
