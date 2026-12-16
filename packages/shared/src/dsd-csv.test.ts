// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { importChannelMapCsv, exportChannelMapCsv, importGroupListCsv, exportGroupListCsv, radioNameList } from './dsd-csv';

const example = (file: string) => readFileSync(new URL(`../../../third_party/dsd-neo/examples/${file}`, import.meta.url), 'utf8');

test.each(['dmr_t3_chan.csv', 'nxdn_chan_map.csv', 'edacs_channel_map.csv'])('channel map round-trips %s', file => {
  const entries = importChannelMapCsv(example(file));
  expect(entries.length).toBeGreaterThan(0);
  expect(importChannelMapCsv(exportChannelMapCsv(entries))).toEqual(entries);
});

test.each(['group.csv', 'group_patterns.csv'])('talkgroup list round-trips %s', file => {
  const entries = importGroupListCsv(example(file));
  expect(entries.length).toBeGreaterThan(0);
  expect(importGroupListCsv(exportGroupListCsv(entries))).toEqual(entries);
});

test('channel map keeps safe columns in any documented channel spelling', () => {
  const rows = importChannelMapCsv('chan,hz,single_key_hex,mode,name\n2-2630,851000000,private,DMR,Dispatch\n0x2a46,851000000,,dmr,Dispatch\n10822,851000000,,dmr,Dispatch');
  expect(rows).toEqual(Array(3).fill({ channel_number: 10822, frequency_hz: 851000000, mode: 'dmr', name: 'Dispatch' }));
  expect(exportChannelMapCsv(rows)).not.toMatch(/private|single_key/);
});

test('group list keeps positional policy and forces blocked media off', () => {
  const rows = importGroupListCsv('id,mode,name,priority,preempt,audio,record,stream,tags\n1200-1299,B,,9,yes,on,on,on,Tag');
  expect(rows[0]).toEqual({ selector: '1200-1299', mode: 'B', name: '', priority: 9, preempt: true,
    audio: false, record: false, stream: false, tags: 'Tag' });
  expect(() => importChannelMapCsv('chan,hz\n1,100M')).toThrow('row 2');
});

test('source ID CSV reads names and honors native selector precedence without applying policy', () => {
  const lookup = radioNameList('\uFEFFid,name,mode,audio\r\n10X*,Pattern,A,on\r\n10x,No star,A,on\r\n'
    + '100-105,First range,A,on\r\n100-105,Last range,A,on\r\n103-104,Small range,A,on\r\n'
    + '104-104,Exact,B,off\r\n104,Duplicate,A,on\r\n101,,B,off\r\n0,Unknown\r\n');
  expect([104, 103, 101, 109, 1099, 0, 900].map(lookup)).toEqual([
    'Exact', 'Small range', 'Last range', 'No star', 'Pattern', undefined, undefined,
  ]);
  expect(radioNameList(example('src.csv'))(1234567)).toBeDefined();
  expect(() => radioNameList('id,mode,name\n14,B,Dispatch')).toThrow('id,name header');
  expect(() => radioNameList('id,name\n4294967296,Invalid')).toThrow('row 2');
  expect(() => radioNameList('id,name\n*0123456789,Invalid')).toThrow('row 2');
});
