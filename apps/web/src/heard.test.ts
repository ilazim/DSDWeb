// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiTelemetry, SystemIdentity } from '@dsdweb/shared';
import { expect, it } from 'vitest';
import { emptyHeard, encryptionFlag, hearCall, hearSystem, systemKey } from './heard';
import { heardTalkgroupRow } from './heard-store';

const identity = (extra: Partial<SystemIdentity>): SystemIdentity => ({ family: 2, system_type: 'p25_trunked', ...extra });

const system = (identityValue: SystemIdentity, seq = 1): ApiTelemetry<'system'> =>
  ({ type: 'system', seq, protocol: 'P25p1', synctype: 0, identity: identityValue });

const call = (extra: Record<string, unknown> = {}, slot = 0): ApiTelemetry<'call'> => ({
  type: 'call', seq: 1,
  slots: [{ slot, state: 2, protocol_label: 'P25p1', tg_id: 1, src_id: 7, ...extra }] as ApiTelemetry<'call'>['slots'],
});

const p25 = (site: number) => identity({ family: 2, nac: 0xc7f, wacn: 0xbee00, sysid: 0xc7b, rfss: 1, site });

it('keeps one entry per system and site', () => {
  let book = emptyHeard();
  book = hearSystem(book, system(p25(14)), 1_000).book;
  const afterFirst = hearSystem(book, system(p25(15), 2), 2_000);
  book = afterFirst.book;
  expect(Object.keys(book)).toHaveLength(2);
  book = hearSystem(book, system(p25(14), 3), 3_000).book;
  expect(Object.keys(book)).toHaveLength(2);
  expect(Object.values(book).find((entry) => entry.site === 14)?.lastHeard).toBe(3_000);
  expect(systemKey('P25p1', p25(14))).not.toBe(systemKey('P25p1', p25(15)));
  expect(systemKey('P25p1', identity({ family: 2, nac: 0x293 }))).toBe('p25:nac:659');
  expect(systemKey('P25p1', identity({ family: 2, nac: 0x293 }))).not.toBe(systemKey('P25p1', identity({ family: 2, nac: 0x294 })));
});

it('moves a system heard by call to its full identity without losing calls', () => {
  const first = hearCall(emptyHeard(), call({ receive_kind: 3, receive_value: 0xc7f, tg_text: 'Dispatch' }), 1_000, {});
  expect(Object.keys(first.book)).toHaveLength(1);
  const next = hearSystem(first.book, system(p25(14), 2), 2_000);
  expect(Object.keys(next.book)).toHaveLength(1);
  const entry = Object.values(next.book)[0];
  expect(entry.key).toBe(systemKey('P25p1', p25(14)));
  expect(entry.wacn).toBe(0xbee00);
  expect(entry.talkgroups[1]?.alias).toBe('Dispatch');
});

it('counts a call once per keyed transmission and links radios to talkgroups', () => {
  let book = emptyHeard();
  const session = {};
  book = hearCall(book, call({}, 0), 1_000, session).book;
  book = hearCall(book, call({ tg_text: 'Dispatch', src_label: 'Unit 7' }, 0), 1_500, session).book;
  let entry = Object.values(book)[0];
  expect(entry.talkgroups[1].calls).toBe(1);
  expect(entry.talkgroups[1].alias).toBe('Dispatch');
  expect(entry.radios[7].calls).toBe(1);
  expect(entry.radios[7].alias).toBe('Unit 7');
  expect(entry.radios[7].talkgroups).toEqual([1]);

  book = hearCall(book, call({ state: 3 }, 0), 2_000, session).book;
  expect(Object.values(book)[0].talkgroups[1].calls).toBe(1);
  book = hearCall(book, call({}, 0), 2_500, session).book;
  book = hearCall(book, call({ tg_id: 2, src_id: 7 }, 1), 3_000, session).book;
  entry = Object.values(book)[0];
  expect(entry.talkgroups[1].calls).toBe(2);
  expect(entry.talkgroups[2].calls).toBe(1);
  expect(entry.radios[7].talkgroups).toEqual([1, 2]);
});

it('marks each talkgroup Clear, Encrypted or Mixed and keeps algorithm and key id', () => {
  let book = emptyHeard();
  const clear = call({ enc: false, algid: 0, kid: 0 });
  const encrypted = call({ enc: true, algid: 128, kid: 0x12 });
  book = hearCall(book, clear, 1_000, {}).book;
  expect(encryptionFlag(Object.values(book)[0].talkgroups[1])).toBe('Clear');

  book = hearCall(emptyHeard(), encrypted, 1_000, {}).book;
  let talkgroup = Object.values(book)[0].talkgroups[1];
  expect(encryptionFlag(talkgroup)).toBe('Encrypted');
  expect(talkgroup.algorithms).toEqual([128]);
  expect(talkgroup.keyIds).toEqual([0x12]);

  book = hearCall(book, call({ state: 3 }), 2_000, {}).book;
  book = hearCall(book, clear, 3_000, {}).book;
  talkgroup = Object.values(book)[0].talkgroups[1];
  expect(encryptionFlag(talkgroup)).toBe('Mixed');
  expect(talkgroup.calls).toBe(2);
});

it('adds a heard talkgroup to a group list as an allowed row', () => {
  const row = heardTalkgroupRow('70ff0c67-aa49-4df3-a257-7ecc878ed082', 4, { id: 100, alias: 'Dispatch' });
  expect(row).toMatchObject({ list_id: '70ff0c67-aa49-4df3-a257-7ecc878ed082', position: 4, selector: '100',
    mode: 'A', name: 'Dispatch', audio: true, record: true, stream: true });
  expect(heardTalkgroupRow('list', 0, { id: 12 }).name).toBe('TG 12');
});
