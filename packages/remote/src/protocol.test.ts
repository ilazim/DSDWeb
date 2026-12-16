// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { decodeClientMessage, decodeHostMessage, encodeMessage, envelope, limits } from './protocol';

const key = 'A'.repeat(87);
const nonce = 'n'.repeat(22);
const hello = { ...envelope('hello'), clientKey: key, nonce };

describe('client messages', () => {
  test('accepts the known types', () => {
    expect(decodeClientMessage(JSON.stringify(hello)).ok).toBe(true);
    expect(decodeClientMessage(JSON.stringify({ ...envelope('request'), id: 'r1', command: 'trunk_set', params: { value: 1 } })).ok).toBe(true);
    expect(decodeClientMessage(JSON.stringify({ ...envelope('history'), id: 'h1', kind: 'events', limit: 50 })).ok).toBe(true);
    expect(decodeClientMessage(JSON.stringify({ ...envelope('ping'), t: 1 })).ok).toBe(true);
  });

  test.each([
    ['unknown type', { ...hello, type: 'subscribe' }],
    ['host message type', { ...envelope('live'), topic: 'call', data: {} }],
    ['extra field', { ...hello, admin: true }],
    ['bad key', { ...hello, clientKey: 'short' }],
    ['bad request id', { ...envelope('request'), id: 'a b', command: 'quit' }],
    ['bad command name', { ...envelope('request'), id: 'r1', command: 'Quit; rm' }],
    ['history limit too big', { ...envelope('history'), id: 'h', kind: 'events', limit: limits.historyPage + 1 }],
    ['history kind', { ...envelope('history'), id: 'h', kind: 'keys', limit: 1 }],
  ])('rejects %s', (_, value) => {
    const result = decodeClientMessage(JSON.stringify(value));
    expect(result.ok).toBe(false);
  });

  test('rejects another version, bad JSON, non-objects and binary frames', () => {
    expect(decodeClientMessage(JSON.stringify({ ...hello, v: 1 }))).toMatchObject({ ok: false, error: { code: 'unsupported_version' } });
    expect(decodeClientMessage('{')).toMatchObject({ ok: false, error: { code: 'bad_message' } });
    expect(decodeClientMessage('[]')).toMatchObject({ ok: false });
    expect(decodeClientMessage('null')).toMatchObject({ ok: false });
    expect(decodeClientMessage(new Uint8Array([1, 2, 3]))).toMatchObject({ ok: false });
  });

  test('limits size in bytes, not characters', () => {
    const request = (params: unknown) => JSON.stringify({ ...envelope('request'), id: 'r', command: 'import_group_list', params });
    expect(decodeClientMessage(request({ csv: 'x'.repeat(limits.reliableBytes) }))).toMatchObject({ ok: false, error: { code: 'too_large' } });
    // Each "é" is two bytes in UTF-8 but one UTF-16 unit.
    const multibyte = 'é'.repeat(limits.reliableBytes / 2 + 100);
    expect(multibyte.length).toBeLessThan(limits.reliableBytes);
    expect(decodeClientMessage(request({ csv: multibyte }))).toMatchObject({ ok: false, error: { code: 'too_large' } });
  });

  test('does not let __proto__ keys through to params', () => {
    const result = decodeClientMessage(`{"v":${hello.v},"type":"request","id":"r","command":"trunk_set","params":{"__proto__":{"admin":true}}}`);
    if (result.ok && result.message.type === 'request') expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });
});

describe('host messages', () => {
  test('accepts live frames and both reply forms', () => {
    expect(decodeHostMessage(JSON.stringify({ ...envelope('live'), topic: 'call', data: { slots: [] } })).ok).toBe(true);
    expect(decodeHostMessage(JSON.stringify({ ...envelope('reply'), id: 'r1', ok: true, result: { cmd: 'x' } })).ok).toBe(true);
    expect(decodeHostMessage(JSON.stringify({ ...envelope('reply'), id: 'r1', ok: false, error: { code: 'denied', message: 'no' } })).ok).toBe(true);
  });

  test('rejects an unknown topic, error code or type', () => {
    expect(decodeHostMessage(JSON.stringify({ ...envelope('live'), topic: 'result', data: {} })).ok).toBe(false);
    expect(decodeHostMessage(JSON.stringify({ ...envelope('reply'), id: 'r1', ok: false, error: { code: 'nope', message: '' } })).ok).toBe(false);
    expect(decodeHostMessage(JSON.stringify({ ...envelope('auth'), signature: 's'.repeat(86) })).ok).toBe(false);
  });

  test('the spectrum channel has a lower size limit', () => {
    const frame = JSON.stringify({ ...envelope('live'), topic: 'call', data: { pad: 'x'.repeat(limits.spectrumBytes) } });
    expect(decodeHostMessage(frame, 'reliable').ok).toBe(true);
    expect(decodeHostMessage(frame, 'spectrum')).toMatchObject({ ok: false, error: { code: 'too_large' } });
  });

  test('encodeMessage refuses a message the peer would reject', () => {
    expect(() => encodeMessage({ ...envelope('live'), topic: 'call', data: { pad: 'x'.repeat(limits.reliableBytes) } })).toThrow(RangeError);
  });
});

test('v2 requires signed initial preferences and strict, unique 24-bit selections', () => {
  const auth = { ...envelope('auth'), signature: 's'.repeat(86) };
  const update = { ...envelope('receive_preferences'), id: 'r1', audioMode: 'mix' };
  const decode = (value: unknown) => decodeClientMessage(JSON.stringify(value));
  expect(decode(auth).ok).toBe(false);
  expect(decode({ ...auth, receivePreferences: { selection: { kind: 'allAllowed' }, audioMode: 'priority' } }).ok).toBe(true);
  for (const ids of [[], [0, 0xffffff], Array.from({ length: 256 }, (_, id) => id)]) {
    expect(decode({ ...update, selection: { kind: 'only', ids } }).ok).toBe(true);
  }
  for (const ids of [[1, 1], [-1], [0x1000000], [1.5], ['1'], Array.from({ length: 257 }, (_, id) => id)]) {
    expect(decode({ ...update, selection: { kind: 'only', ids } }).ok).toBe(false);
  }
  expect(decode({ ...update, selection: { kind: 'allAllowed', ids: [] } }).ok).toBe(false);
  expect(decode({ ...update, selection: { kind: 'allAllowed' }, mode: 'full' }).ok).toBe(false);
});
