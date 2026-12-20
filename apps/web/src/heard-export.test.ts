// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { read, sheetToArray } from 'xlsx-format';
import { makeHeardWorkbook } from './heard-export';
import type { HeardBook, HeardSystem, HeardTalkgroup } from './heard';

const time = Date.UTC(2026, 0, 2, 3, 4, 5);
const talkgroup = (id: number, alias: string): HeardTalkgroup => ({
  id, alias, calls: 2, clearCalls: 1, encryptedCalls: 1, algorithms: [128], keyIds: [31], lastHeard: time,
});
const system = (key: string, details: Partial<HeardSystem>): HeardSystem => ({
  key, protocol: 'P25p1', family: 2, type: 'P25 Trunked', nac: 0, siteText: '=North & South <Site>',
  controlHz: [852_000_000], voiceHz: [853_000_000, 853_012_500], firstHeard: time - 1000, lastHeard: time,
  talkgroups: {}, radios: {}, ...details,
});

it('writes Heard summary sheets and keeps radio membership scoped to each system and talkgroup', async () => {
  const alias = '=SUM(1,2) [Ops]:/\\*? & ' + '🚒'.repeat(10);
  const literalRadio = '@Unit <&> "7"\n_x0041_';
  const first = system('p25:test:1', {
    talkgroups: { 7: talkgroup(7, alias), 8: talkgroup(8, "'Local'"), 9: talkgroup(9, '') },
    radios: {
      11: { id: 11, alias: literalRadio, calls: 3, lastHeard: time, talkgroups: [7, 8] },
      12: { id: 12, alias: '00012', calls: 1, lastHeard: time, talkgroups: [8] },
      13: { id: 13, alias: 'Unassigned', calls: 1, lastHeard: time, talkgroups: [] },
    },
  });
  const second = system('p25:test:2', {
    talkgroups: { 7: talkgroup(7, alias.toLowerCase()) },
    radios: { 21: { id: 21, alias: '+Unit 21', calls: 0, lastHeard: time, talkgroups: [7] } },
  });
  const book: HeardBook = { [first.key]: first, [second.key]: second };
  const original = structuredClone(book);
  const workbook = await read(await makeHeardWorkbook(book));
  const { SheetNames: names, Sheets: sheets } = workbook;

  expect(book).toEqual(original);
  expect(names.slice(0, 2)).toEqual(['System Details', 'Observed Talkgroup Details']);
  expect(names).toHaveLength(6);
  expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
  for (const name of names) {
    expect(name.length).toBeLessThanOrEqual(31);
    expect(name).not.toMatch(/[\\/:*?\[\]\p{Cc}\p{Cs}]|^'|'$/u);
  }

  const systems = sheetToArray(sheets[names[0]], { defval: null });
  expect(systems.slice(1).map((row) => row[0])).toEqual([first.key, second.key]);
  expect(systems[1].slice(2, 6)).toEqual(['P25p1', 'P25 Trunked', null, 0]);
  expect(systems[1].slice(15)).toEqual([
    first.siteText, '852000000', '853000000, 853012500', '2026-01-02T03:04:04.000Z', '2026-01-02T03:04:05.000Z',
  ]);
  const groups = sheetToArray(sheets[names[1]]).slice(1);
  expect(groups.map((row) => [row[0], row[2], row[11]])).toEqual([
    [first.key, 7, names[2]], [first.key, 8, names[3]], [first.key, 9, names[4]], [second.key, 7, names[5]],
  ]);
  expect(groups[0].slice(3, 11)).toEqual([alias, 2, 1, 1, 'Mixed', '128', '31', '2026-01-02T03:04:05.000Z']);
  expect(sheets[names[1]].D2).toMatchObject({ t: 's', v: alias });
  expect(sheets[names[1]].D2.f).toBeUndefined();

  const radioRows = (name: string) => sheetToArray(sheets[name], { blankrows: true }).slice(4)
    .map((row) => row.slice(0, 3));
  expect(radioRows(names[2])).toEqual([[11, literalRadio, 3]]);
  expect(radioRows(names[3])).toEqual([[11, literalRadio, 3], [12, '00012', 1]]);
  expect(radioRows(names[4])).toEqual([]);
  expect(radioRows(names[5])).toEqual([[21, '+Unit 21', 0]]);
  expect(sheets[names[5]].A2.v).toBe(second.key);
  expect(sheets[names[5]].C2.v).toBe(7);
});

it('keeps a system with no talkgroups in the overview', async () => {
  const receiver = system('p25:test', {});
  const { SheetNames, Sheets } = await read(await makeHeardWorkbook({ [receiver.key]: receiver }));
  expect(SheetNames).toEqual(['System Details', 'Observed Talkgroup Details']);
  expect(Sheets[SheetNames[0]].A2.v).toBe(receiver.key);
  expect(sheetToArray(Sheets[SheetNames[1]])).toHaveLength(1);
});
