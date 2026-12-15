// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { decodeClientMessage, decodeHostMessage, encodeMessage, limits } from './protocol';

const key = 'A'.repeat(87);
const nonce = 'n'.repeat(22);
const hello = { v: 1, type: 'hello', clientKey: key, nonce };

describe('client messages', () => {
  test('accepts the known types', () => {
    expect(decodeClientMessage(JSON.stringify(hello)).ok).toBe(true);
    expect(decodeClientMessage(JSON.stringify({ v: 1, type: 'request', id: 'r1', command: 'trunk_set', params: { value: 1 } })).ok).toBe(true);
    expect(decodeClientMessage(JSON.stringify({ v: 1, type: 'history', id: 'h1', kind: 'events', limit: 50 })).ok).toBe(true);
    expect(decodeClientMessage(JSON.stringify({ v: 1, type: 'ping', t: 1 })).ok).toBe(true);
  });

  test.each([
    ['unknown type', { v: 1, type: 'subscribe', topics: ['all'] }],
    ['host message type', { v: 1, type: 'live', topic: 'call', data: {} }],
    ['extra field', { ...hello, admin: true }],
    ['bad key', { ...hello, clientKey: 'short' }],
    ['bad request id', { v: 1, type: 'request', id: 'a b', command: 'quit' }],
    ['bad command name', { v: 1, type: 'request', id: 'r1', command: 'Quit; rm' }],
    ['history limit too big', { v: 1, type: 'history', id: 'h', kind: 'events', limit: limits.historyPage + 1 }],
    ['history kind', { v: 1, type: 'history', id: 'h', kind: 'keys', limit: 1 }],
  ])('rejects %s', (_, value) => {
    const result = decodeClientMessage(JSON.stringify(value));
    expect(result.ok).toBe(false);
  });

  test('rejects another version, bad JSON, non-objects and binary frames', () => {
    expect(decodeClientMessage(JSON.stringify({ ...hello, v: 2 }))).toMatchObject({ ok: false, error: { code: 'unsupported_version' } });
    expect(decodeClientMessage('{')).toMatchObject({ ok: false, error: { code: 'bad_message' } });
    expect(decodeClientMessage('[]')).toMatchObject({ ok: false });
    expect(decodeClientMessage('null')).toMatchObject({ ok: false });
    expect(decodeClientMessage(new Uint8Array([1, 2, 3]))).toMatchObject({ ok: false });
  });

  test('limits size in bytes, not characters', () => {
    const request = (params: unknown) => JSON.stringify({ v: 1, type: 'request', id: 'r', command: 'import_group_list', params });
    expect(decodeClientMessage(request({ csv: 'x'.repeat(limits.reliableBytes) }))).toMatchObject({ ok: false, error: { code: 'too_large' } });
    // Each "é" is two bytes in UTF-8 but one UTF-16 unit.
    const multibyte = 'é'.repeat(limits.reliableBytes / 2 + 100);
    expect(multibyte.length).toBeLessThan(limits.reliableBytes);
    expect(decodeClientMessage(request({ csv: multibyte }))).toMatchObject({ ok: false, error: { code: 'too_large' } });
  });

  test('does not let __proto__ keys through to params', () => {
    const result = decodeClientMessage('{"v":1,"type":"request","id":"r","command":"trunk_set","params":{"__proto__":{"admin":true}}}');
    if (result.ok && result.message.type === 'request') expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });
});

describe('host messages', () => {
  test('accepts live frames and both reply forms', () => {
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'live', topic: 'call', data: { slots: [] } })).ok).toBe(true);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'reply', id: 'r1', ok: true, result: { cmd: 'x' } })).ok).toBe(true);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'reply', id: 'r1', ok: false, error: { code: 'denied', message: 'no' } })).ok).toBe(true);
  });

  test('rejects an unknown topic, error code or type', () => {
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'live', topic: 'result', data: {} })).ok).toBe(false);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'reply', id: 'r1', ok: false, error: { code: 'nope', message: '' } })).ok).toBe(false);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'auth', signature: 's'.repeat(86) })).ok).toBe(false);
  });

  test('the spectrum channel has a lower size limit', () => {
    const frame = JSON.stringify({ v: 1, type: 'live', topic: 'call', data: { pad: 'x'.repeat(limits.spectrumBytes) } });
    expect(decodeHostMessage(frame, 'reliable').ok).toBe(true);
    expect(decodeHostMessage(frame, 'spectrum')).toMatchObject({ ok: false, error: { code: 'too_large' } });
  });

  test('encodeMessage refuses a message the peer would reject', () => {
    expect(() => encodeMessage({ v: 1, type: 'live', topic: 'call', data: { pad: 'x'.repeat(limits.reliableBytes) } })).toThrow(RangeError);
  });
});
