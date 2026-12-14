// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from 'vitest';
import { sessionKeyArgs } from './session-keys';

test('serializes direct keys and materializes keyring and map in worker MEMFS', () => {
  const writes = new Map<string, string>();
  const write = (path: string, bytes: Uint8Array) => writes.set(path, new TextDecoder().decode(bytes));
  const aes = '00112233445566778899aabbccddeeff';
  expect(sessionKeyArgs([
    { kind: 'aes', value: aes }, { kind: 'basic-privacy', value: 0 },
    { kind: 'rc4-des', value: '0' },
    { kind: 'hex-keyring', value: [{ id: 31, words: ['1234', '0'] }] },
    { kind: 'dmr-talkgroup-map', value: [{ talkgroup: 1200, keyId: 31 }] },
  ], write)).toEqual(['-H', '0011223344556677 8899aabbccddeeff', '-b', '0',
    '-1', '0', '-K', '/work/keys-hex.csv', '--dmr-tg-key-csv', '/work/dmr-map.csv']);
  expect(writes.get('/work/keys-hex.csv')).toBe('keyid(hex),value0,value1,value2,value3\n1f,1234,0\n');
  expect(writes.get('/work/dmr-map.csv')).toBe('tg,keyid\n1200,1f\n');
});

test('rejects malformed or conflicting keys without including material in the error', () => {
  const write = vi.fn();
  expect(() => sessionKeyArgs([{ kind: 'm17-aes', value: '--show-keys' }], write)).toThrow(/^Invalid decoder session keys$/);
  expect(() => sessionKeyArgs([{ kind: 'basic-privacy', value: 0 }, { kind: 'basic-privacy', value: 1 }], write)).toThrow();
  const aes = '00112233445566778899aabbccddeeff';
  expect(() => sessionKeyArgs([{ kind: 'aes', value: aes }, { kind: 'm17-aes', value: aes }], write)).toThrow();
  expect(write).not.toHaveBeenCalled();
});
