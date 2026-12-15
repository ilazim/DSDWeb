// SPDX-License-Identifier: GPL-3.0-or-later
import { radioKeySchema, type RadioKey } from '@dsdweb/shared';

export const structuredKinds = ['decimal-keyring', 'hex-keyring', 'dmr-talkgroup-map', 'vertex-keystreams', 'keystream'] as const;
export type StructuredKind = (typeof structuredKinds)[number];
export const isStructuredKind = (kind: string): kind is StructuredKind => (structuredKinds as readonly string[]).includes(kind);

export interface Column { label: string; masked: boolean; optional?: boolean }

const keystreamColumns: Column[] = [
  { label: 'Bits', masked: false }, { label: 'Keystream hex', masked: true },
  { label: 'Offset', masked: false, optional: true }, { label: 'Step', masked: false, optional: true },
];

export const structuredColumns: Record<StructuredKind, Column[]> = {
  'decimal-keyring': [{ label: 'Key ID (dec)', masked: false }, { label: 'Key (dec)', masked: true }],
  'hex-keyring': [{ label: 'Key ID (hex)', masked: false }, { label: 'Word 0', masked: true },
    ...[1, 2, 3].map((index) => ({ label: `Word ${index}`, masked: true, optional: true }))],
  'dmr-talkgroup-map': [{ label: 'Talkgroup (dec)', masked: false }, { label: 'Key ID (hex)', masked: false }],
  'vertex-keystreams': [{ label: 'Key (hex)', masked: true }, ...keystreamColumns],
  keystream: keystreamColumns,
};

export const maxRows: Record<StructuredKind, number> = {
  'decimal-keyring': 65536, 'hex-keyring': 65536, 'dmr-talkgroup-map': 256, 'vertex-keystreams': 64, keystream: 1,
};

export const emptyRow = (kind: StructuredKind) => structuredColumns[kind].map(() => '');

const dec = /^\d+$/;
const hex = /^[a-f\d]+$/i;
const noPrefix = (text: string) => text.replace(/^0x/i, '');

// Messages name the row and column only, never the value.
function fail(row: number, label: string, rule: string): never {
  throw new Error(`Row ${row}: ${label} ${rule}`);
}

function checkNumber(row: number, label: string, text: string, min: number, max: number) {
  if (!dec.test(text) || text.length > 12 || Number(text) < min || Number(text) > max) fail(row, label, `must be a whole number from ${min} to ${max}`);
  return Number(text);
}

function checkHexWord(row: number, label: string, text: string) {
  if (!hex.test(text) || text.length > 16) fail(row, label, 'must be 1 to 16 hex digits');
  return text;
}

function buildStream(row: number, [bitsText, streamHex, offsetText, stepText]: string[]) {
  const bits = checkNumber(row, 'Bits', bitsText, 1, 882);
  const data = noPrefix(streamHex);
  if (!hex.test(data) || data.length % 2 || data.length > 224) fail(row, 'Keystream hex', 'must be whole bytes of hex, at most 112 bytes');
  if (data.length < Math.ceil(bits / 8) * 2) fail(row, 'Keystream hex', 'is shorter than the bit count');
  const offset = offsetText ? checkNumber(row, 'Offset', offsetText, 0, 0xffffffff) : undefined;
  const step = stepText ? checkNumber(row, 'Step', stepText, 0, 0xffffffff) : undefined;
  if (step !== undefined && offset === undefined) fail(row, 'Step', 'needs an offset');
  return { bits, hex: data, ...(offset === undefined ? {} : { offset }), ...(step === undefined ? {} : { step }) };
}

/** Builds one key from editor rows, rejecting bad rows with a message that never repeats key material. */
export function buildStructured(kind: StructuredKind, input: readonly (readonly string[])[]): RadioKey {
  const rows = input.map((cells) => cells.map((cell) => cell.trim())).filter((cells) => cells.some(Boolean));
  if (!rows.length) throw new Error('Add at least one row');
  if (rows.length > maxRows[kind]) throw new Error(`At most ${maxRows[kind]} rows are allowed for this kind`);
  const columns = structuredColumns[kind];
  rows.forEach((cells, index) => columns.forEach(({ label, optional }, column) => {
    if (!cells[column] && !optional) fail(index + 1, label, 'is required');
  }));
  let value: unknown;
  switch (kind) {
    case 'decimal-keyring':
      value = rows.map(([id, key], index) => {
        const idValue = checkNumber(index + 1, 'Key ID', id, 0, 0xffffff);
        if (!dec.test(key) || key.length > 20 || BigInt(key) > 0xffffffffffn) fail(index + 1, 'Key', 'must be a decimal number up to 40 bits');
        return { id: idValue, key };
      });
      break;
    case 'hex-keyring':
      value = rows.map(([id, ...words], index) => {
        if (!hex.test(id) || id.length > 4) fail(index + 1, 'Key ID', 'must be 1 to 4 hex digits');
        const used = words.filter(Boolean);
        if (words.findIndex((word) => !word) !== -1 && words.slice(words.findIndex((word) => !word)).some(Boolean)) fail(index + 1, 'Words', 'must not skip a word');
        return { id: parseInt(id, 16), words: used.map((word) => checkHexWord(index + 1, 'Word', noPrefix(word))) };
      });
      break;
    case 'dmr-talkgroup-map':
      value = rows.map(([tg, keyId], index) => {
        if (!hex.test(keyId) || keyId.length > 2) fail(index + 1, 'Key ID', 'must be 1 or 2 hex digits (00 to FF)');
        return { talkgroup: checkNumber(index + 1, 'Talkgroup', tg, 1, 0xffffff), keyId: parseInt(keyId, 16) };
      });
      break;
    case 'vertex-keystreams':
      value = rows.map(([key, ...stream], index) => ({ key: checkHexWord(index + 1, 'Key', noPrefix(key)), stream: buildStream(index + 1, stream) }));
      break;
    case 'keystream':
      value = buildStream(1, rows[0]);
      break;
  }
  const parsed = radioKeySchema.safeParse({ kind, value });
  if (!parsed.success) throw new Error('These rows are not a valid key for this kind');
  return parsed.data;
}

const fieldCount = (kind: StructuredKind) => structuredColumns[kind].length;

/** Parses CSV text in the decoder's formats into editor rows. A header row is skipped when its first cell is not a valid ID. */
export function parseKeyCsv(kind: StructuredKind, text: string): string[][] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const firstCell = (line: string) => noPrefix(line.split(',')[0].trim());
  const first = kind === 'keystream' ? (line: string) => firstCell(line).split(':')[0] : firstCell;
  const header = lines.length > 0 && !(kind === 'decimal-keyring' || kind === 'dmr-talkgroup-map' || kind === 'keystream' ? dec : hex).test(first(lines[0]));
  const body = header ? lines.slice(1) : lines;
  if (!body.length) throw new Error('The CSV has no rows');
  if (body.length > maxRows[kind]) throw new Error(`At most ${maxRows[kind]} rows are allowed for this kind`);
  return body.map((line, index) => {
    const cells = line.split(',').map((cell) => cell.trim());
    if (cells.some((cell) => /["']/.test(cell))) throw new Error(`Row ${index + 1}: quoted cells are not supported`);
    if (kind === 'vertex-keystreams') {
      if (cells.length < 2) throw new Error(`Row ${index + 1}: expected key and keystream spec`);
      const [bits = '', data = '', offset = '', step = ''] = cells[1].split(':');
      return [cells[0], bits, data, offset, step];
    }
    if (kind === 'keystream') {
      const [bits = '', data = '', offset = '', step = ''] = cells[0].split(':');
      return [bits, data, offset, step];
    }
    const count = fieldCount(kind);
    if (cells.length < count - (kind === 'hex-keyring' ? 3 : 0)) throw new Error(`Row ${index + 1}: expected ${count} columns`);
    return Array.from({ length: count }, (_, column) => cells[column] ?? '');
  });
}
