// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { inbandArgs } from './inband-args';

const radio = { frequencyHz: 390_450_000, sampleRate: 1_024_000 };

it('adds nothing unless in-band following is on', () => {
  expect(inbandArgs({ ...radio })).toEqual([]);
  expect(inbandArgs({ ...radio, inband: false, spanCenterHz: 390_575_000 })).toEqual([]);
});

it('passes the flag, and the span centre when one is planned and still holds the start channel', () => {
  expect(inbandArgs({ ...radio, inband: true })).toEqual(['--rtl-inband']);
  expect(inbandArgs({ ...radio, inband: true, spanCenterHz: 390_575_000 })).toEqual(['--rtl-inband', '--rtl-span-center', '390575000']);
  expect(inbandArgs({ ...radio, inband: true, spanCenterHz: 0.5 })).toEqual(['--rtl-inband']);
});

it('drops a stale span centre whose span no longer holds the start channel', () => {
  expect(inbandArgs({ ...radio, frequencyHz: 427_562_500, inband: true, spanCenterHz: 390_575_000 })).toEqual(['--rtl-inband']);
  expect(inbandArgs({ ...radio, sampleRate: 1_024_000, frequencyHz: 390_575_000 + 256_000 + 5_000, inband: true, spanCenterHz: 390_575_000 })).toEqual(['--rtl-inband']);
});
