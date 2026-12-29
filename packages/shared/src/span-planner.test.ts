// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { exportChannelMapCsv, importChannelMapCsv } from './dsd-csv';
import { fitsSpan, fixedRtlMaxHz, fixedRtlMinHz, planFixedSpan, planFrom, planRates, planSpan } from './span-planner';

const mhz = (value: number) => Math.round(value * 1e6);
const row = (channel_number: number, value: number) => ({ channel_number, frequency_hz: mhz(value) });
const lcns = (channels: readonly { lcn?: number }[]) => channels.map(({ lcn }) => lcn);

it('puts a lone control channel in the lowest rate, clear of DC', () => {
  const plan = planSpan(mhz(390.45), [])!;
  expect(plan.rateHz).toBe(planRates[0]);
  expect(plan.complete).toBe(true);
  expect(Math.abs(plan.tunerHz - mhz(390.45))).toBeGreaterThanOrEqual(22_500);
  expect(plan.spanCenterHz).toBe(plan.tunerHz - plan.rateHz / 4);
});

it('plans the P25 system from the channels its control channel resolved, at 1.024 MS/s', () => {
  const seen = [390.475, 390.5, 390.525, 390.55, 390.7, 390.95].map(mhz);
  const plan = planFrom({ controlHz: mhz(390.45), granted: seen })!;
  expect(plan.rateHz).toBe(1_024_000);
  expect(plan.complete).toBe(true);
  expect(plan.covered).toHaveLength(7);
  // 25 kHz channel spacing leaves no room for the spur between the first five: the tuner sits above them.
  for (const channel of plan.covered) expect(fitsSpan(channel.hz, plan.tunerHz, plan.rateHz)).toBe(true);
});

const capacityMax = [row(27, 428.0635), row(28, 428.3145), row(29, 428.56325), row(30, 428.8145)];

it('plans the Capacity Max site: a 1.252 MHz spread needs more than 1.536 MS/s and fits 1.92', () => {
  const plan = planFrom({ controlHz: mhz(427.5625), map: capacityMax })!;
  expect(plan.rateHz).toBe(1_920_000);
  expect(plan.complete).toBe(true);
  expect(lcns(plan.covered)).toEqual([undefined, 27, 28, 29, 30]);
  expect(plan.usable.high - plan.usable.low).toBeCloseTo(plan.rateHz * 0.8);
  expect(planSpan(mhz(427.5625), capacityMax.map((r) => ({ hz: r.frequency_hz, lcn: r.channel_number })))!.rateHz)
    .toBeLessThanOrEqual(2_048_000);
});

it('reports the LCNs that stay outside when the spread is wider than 2.4 MS/s allows', () => {
  // The control channel to LCN 3 is 1.75 MHz: past what 2.048 MS/s holds (1.61 MHz), inside 2.4 MS/s (1.90 MHz).
  const wide = [row(1, 390.5), row(2, 391.2), row(3, 392.2), row(4, 393.9)];
  const plan = planFrom({ controlHz: mhz(390.45), map: wide })!;
  expect(plan.rateHz).toBe(2_400_000);
  expect(plan.complete).toBe(false);
  expect(lcns(plan.outside)).toEqual([4]);
  expect(lcns(plan.covered)).toEqual([undefined, 1, 2, 3]);
  expect(plan.covered.some((channel) => channel.hz === mhz(390.45))).toBe(true);
  expect(plan.covered.length + plan.outside.length).toBe(5);
  // Narrower rates cover fewer, so none of them is picked.
  expect(planSpan(mhz(390.45), wide.map((r) => ({ hz: r.frequency_hz, lcn: r.channel_number })))!.rateHz).toBe(2_400_000);
});

it('keeps every covered channel 12.5 kHz clear of DC (10 kHz) and the span edges', () => {
  const plan = planFrom({ controlHz: mhz(851.0125), map: [row(1, 851.0375), row(2, 851.0625), row(3, 851.3), row(4, 851.9)] })!;
  for (const { hz } of plan.covered) {
    const distance = Math.abs(hz - plan.tunerHz);
    expect(distance).toBeGreaterThanOrEqual(22_500);
    expect(distance + 12_500).toBeLessThanOrEqual(plan.rateHz * 0.4);
  }
});

it('never adds a channel only because a neighbour or adjacent site announced it', () => {
  const announcedOnly = [mhz(428.9), mhz(429.4)];
  const without = planFrom({ controlHz: mhz(427.5625), map: capacityMax })!;
  const withAnnouncement = planFrom({ controlHz: mhz(427.5625), map: capacityMax, announced: announcedOnly })!;
  expect(withAnnouncement).toEqual(without);
  expect(withAnnouncement.covered.map((channel) => channel.hz)).not.toContain(announcedOnly[1]);
});

it('counts a mapped neighbour channel only once a grant names it', () => {
  const neighbour = row(9, 429.4);
  const announced = [neighbour.frequency_hz];
  const quiet = planFrom({ controlHz: mhz(427.5625), map: [...capacityMax, neighbour], announced })!;
  expect(lcns([...quiet.covered, ...quiet.outside])).not.toContain(9);
  const granted = planFrom({ controlHz: mhz(427.5625), map: [...capacityMax, neighbour], announced, granted: [neighbour.frequency_hz] })!;
  expect(lcns([...granted.covered, ...granted.outside])).toContain(9);
});

it('builds the same plan from the synthetic Capacity Max channel map CSV', () => {
  const csv = ['ChannelNumber(dec),frequency(Hz),note', '0,427562500,default cc', '27,428063500,Tier3 Chan 55/56',
    '28,428314500,Tier3 Chan 57/58', '29,428563250,Tier3 Chan 59/60', '30,428814500,Tier3 Chan 61/62'].join('\n');
  // The key-0 row seeds the control-channel hunt; it names no payload channel.
  const rows = importChannelMapCsv(csv.replace(/\n/g, '\n').replace('ChannelNumber(dec),frequency(Hz),note', 'channel_number,frequency_hz,name'))
    .filter((entry) => entry.channel_number !== 0);
  expect(exportChannelMapCsv(rows).split('\n')).toHaveLength(6);
  const plan = planFrom({ controlHz: 427_562_500, map: rows })!;
  expect(plan.complete).toBe(true);
  expect(lcns(plan.covered)).toEqual([undefined, 27, 28, 29, 30]);
});

it('returns nothing without a channel', () => {
  expect(planSpan(undefined, [])).toBeUndefined();
});

it('centers all fixed carriers, moving off a carrier at the midpoint and scaling the rate for the extremes', () => {
  expect(planFixedSpan([600_400_000, 600_150_000])).toEqual({ tunerHz: 600_275_000, rateHz: 1_024_000 });
  const channels = [850_000_000, 850_875_000, 851_750_000];
  const { tunerHz, rateHz } = planFixedSpan(channels);
  expect(rateHz).toBe(2_400_000);
  expect(tunerHz).toBe(850_852_000);
  expect(channels.every(hz => fitsSpan(hz, tunerHz - 500, rateHz - 8))).toBe(true);
  expect(channels.every(hz => fitsSpan(hz, tunerHz + 500, rateHz - 8))).toBe(true);
});

it('fits an exact mathematical boundary and keeps physical centers in tuner range', () => {
  const maxSpread = [850_000_000, 851_895_000];
  expect(planFixedSpan(maxSpread)).toEqual({ tunerHz: 850_947_500, rateHz: 2_400_000 });
  expect(planFixedSpan([fixedRtlMinHz]).tunerHz).toBeGreaterThan(fixedRtlMinHz);
  expect(planFixedSpan([fixedRtlMaxHz]).tunerHz).toBeLessThan(fixedRtlMaxHz);
});

it('rejects bad, duplicate, too-wide and DC-blocked fixed carriers without omitting any', () => {
  expect(() => planFixedSpan([])).toThrow('at least one');
  for (const value of [0, -1, 12, Number.MAX_SAFE_INTEGER, NaN, fixedRtlMaxHz + 1, 600_150_000.1]) {
    expect(() => planFixedSpan([value])).toThrow('28.8–1766');
  }
  expect(() => planFixedSpan([600_150_000, 600_150_000])).toThrow('distinct');
  expect(() => planFixedSpan([fixedRtlMinHz, fixedRtlMaxHz])).toThrow('fit every VFO');
  expect(() => planFixedSpan([850_000_000, 850_947_500, 851_895_000])).toThrow('fit every VFO');
});
