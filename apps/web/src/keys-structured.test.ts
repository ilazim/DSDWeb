// SPDX-License-Identifier: GPL-3.0-or-later
import { sessionKeyArgs } from '../../../packages/engine/src/session-keys';
import { expect, it } from 'vitest';
import { buildStructured, parseKeyCsv } from './keys-structured';

const secret = 'a753bc945de5e0f1';

it('builds keyrings, maps and keystreams from rows', () => {
  expect(buildStructured('hex-keyring', [['C197', secret, '0', '', '']])).toEqual({ kind: 'hex-keyring', value: [{ id: 0xc197, words: [secret, '0'] }] });
  expect(buildStructured('decimal-keyring', [['12', '48713912656']])).toEqual({ kind: 'decimal-keyring', value: [{ id: 12, key: '48713912656' }] });
  expect(buildStructured('dmr-talkgroup-map', [['4567', '0C']])).toEqual({ kind: 'dmr-talkgroup-map', value: [{ talkgroup: 4567, keyId: 12 }] });
  expect(buildStructured('keystream', [['49', 'ED0AED4AED4AED4A', '', '']])).toEqual({ kind: 'keystream', value: { bits: 49, hex: 'ED0AED4AED4AED4A' } });
  expect(buildStructured('vertex-keystreams', [['0xA1B2C3D4E5', '168', '0123456789ABCDEF0123456789ABCDEF0123456789', '0', '49']]).value)
    .toEqual([{ key: 'A1B2C3D4E5', stream: { bits: 168, hex: '0123456789ABCDEF0123456789ABCDEF0123456789', offset: 0, step: 49 } }]);
});

it('rejects bad rows without echoing key material', () => {
  const cases: [Parameters<typeof buildStructured>[0], string[][], RegExp][] = [
    ['dmr-talkgroup-map', [['0', '01']], /Row 1: Talkgroup/],
    ['dmr-talkgroup-map', [['5', '100']], /Row 1: Key ID/],
    ['decimal-keyring', [['1', '1099511627776']], /Row 1: Key /],
    ['hex-keyring', [['1', secret + '0']], /Row 1: Word/],
    ['hex-keyring', [['1', secret, '', secret]], /Row 1: Words/],
    ['hex-keyring', [['10000', secret]], /Row 1: Key ID/],
    ['keystream', [['49', 'abc']], /Keystream hex/],
    ['keystream', [['49', 'abcd']], /shorter/],
    ['keystream', [['10', 'abcd', '', '5']], /needs an offset/],
    ['vertex-keystreams', [['zz', '8', 'ab']], /Row 1: Key/],
  ];
  for (const [kind, rows, message] of cases) {
    let text = '';
    try { buildStructured(kind, rows); } catch (error) { text = (error as Error).message; }
    expect(text).toMatch(message);
    for (const cell of rows.flat().filter((cell) => cell.length > 6)) expect(text).not.toContain(cell);
  }
  expect(() => buildStructured('dmr-talkgroup-map', [['', '']])).toThrow(/at least one row/);
  expect(() => buildStructured('dmr-talkgroup-map', Array.from({ length: 257 }, (_, index) => [String(index + 1), '1']))).toThrow(/At most 256/);
});

it('parses the decoder CSV formats, skipping headers', () => {
  expect(parseKeyCsv('hex-keyring', `keyid(hex),value0,value1,value2,value3\nC197,${secret},EC1970F8565154E6\n`))
    .toEqual([['C197', secret, 'EC1970F8565154E6', '', '']]);
  expect(parseKeyCsv('decimal-keyring', 'key id (dec),value\n2,70\n12,48713912656')).toEqual([['2', '70'], ['12', '48713912656']]);
  expect(parseKeyCsv('dmr-talkgroup-map', 'tg (dec),keyid (hex)\r\n123,02\r\n')).toEqual([['123', '02']]);
  expect(parseKeyCsv('vertex-keystreams', 'key_hex,keystream_spec,notes\n1234567891,49:ED0AED4AED4AED4A,x\n0xA1B2C3D4E5,168:01:0:49'))
    .toEqual([['1234567891', '49', 'ED0AED4AED4AED4A', '', ''], ['0xA1B2C3D4E5', '168', '01', '0', '49']]);
  expect(parseKeyCsv('keystream', '49:ED0AED4AED4AED4A:0:49')).toEqual([['49', 'ED0AED4AED4AED4A', '0', '49']]);
  expect(() => parseKeyCsv('dmr-talkgroup-map', 'tg,keyid\n')).toThrow(/no rows/);
  expect(() => parseKeyCsv('dmr-talkgroup-map', '1')).toThrow(/Row 1/);
});

it('passes built keys to the engine as decoder CSV files and arguments', () => {
  const files = new Map<string, string>();
  const args = sessionKeyArgs([
    buildStructured('decimal-keyring', [['12', '48713912656']]),
    buildStructured('dmr-talkgroup-map', [['4567', '0C']]),
    buildStructured('vertex-keystreams', [['0xA1B2C3D4E5', '168', '0123456789ABCDEF0123456789ABCDEF0123456789', '0', '49']]),
    buildStructured('keystream', [['49', 'ED0AED4AED4AED4A', '0', '49']]),
  ], (path, bytes) => files.set(path, new TextDecoder().decode(bytes)));
  expect(args).toEqual(['-k', '/work/keys-dec.csv', '--dmr-tg-key-csv', '/work/dmr-map.csv',
    '--dmr-vertex-ks-csv', '/work/vertex-keys.csv', '-S', '49:ED0AED4AED4AED4A:0:49']);
  expect(files.get('/work/keys-dec.csv')).toBe('key_id,value\n12,48713912656\n');
  expect(files.get('/work/dmr-map.csv')).toBe('tg,keyid\n4567,c\n');
  expect(files.get('/work/vertex-keys.csv')).toBe('key_hex,keystream_spec\nA1B2C3D4E5,168:0123456789ABCDEF0123456789ABCDEF0123456789:0:49\n');
});
