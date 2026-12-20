// SPDX-License-Identifier: GPL-3.0-or-later
import { pickAudible, type CallView, type PlaybackMode } from '@dsdweb/trunking';
import { expect, it } from 'vitest';
import { createSpanAudio } from './span-audio';

const call = (id: string, priority: number, muted = false): CallView => ({
  callId: id, decoderCallId: id, site: 'test', freqHz: 500_000_000 + priority * 12_500, slot: 0,
  protocol: 'dmr', kind: 'group', tg: priority, src: null, enc: false, emergency: false, lane: id, generation: 1,
  state: 'active', muted, decryptable: false, algid: null, kid: null, priority, startedAtMs: 0, assignedAtMs: 0, lastGrantAtMs: 0,
});
const block = (samplePos: number, value: number) => ({ samplePos, samples: new Int16Array(160).fill(value) });
const pick = (calls: readonly CallView[], mode: PlaybackMode) => {
  const ids = pickAudible(calls, mode);
  return calls.filter(call => ids.includes(call.callId));
};

it('aligns jittered lane callbacks and applies the selected local playback mode without mixing muted calls', () => {
  let now = 0;
  const output: { value: number; ids: string[] }[] = [];
  const audio = createSpanAudio({ now: () => now, pick,
    output: (samples, calls) => output.push({ value: samples[0], ids: calls.map(call => call.callId) }) });
  const a = call('a', 5), b = call('b', 10), muted = call('muted', 20, true);
  audio.offer(block(16_005, 10_000), a);
  now = 80;
  audio.offer(block(15_990, 7_000), b);
  audio.offer(block(16_012, 32_767), muted);
  audio.tick('mix');
  expect(output).toEqual([]);
  now = 170;
  audio.tick('mix');
  expect(output).toEqual([{ value: 8_500, ids: ['a', 'b'] }]);
  audio.offer(block(16_160, 10_000), a);
  audio.offer(block(16_155, 7_000), b);
  now = 190;
  audio.tick('priority');
  expect(output.at(-1)).toEqual({ value: 7_000, ids: ['b'] });
});

it('drops revoked and stale samples while preserving the other slot and resetting across epochs', () => {
  let now = 0;
  const output: number[] = [];
  const audio = createSpanAudio({ now: () => now, pick, output: samples => output.push(samples[0]) });
  audio.offer(block(3_200, 11), call('left', 10));
  audio.offer(block(3_200, 22), call('right', 4));
  audio.remove('left');
  now = 160;
  audio.tick('priority');
  expect(output).toEqual([22]);
  audio.offer(block(3_360, 33), call('right', 4));
  now = 550;
  audio.tick('mix');
  expect(output).not.toContain(33);
  audio.reset();
  audio.offer(block(0, 44), call('new', 5));
  now = 710;
  audio.tick('mix');
  expect(output.at(-1)).toBe(44);
});

it('identifies missing span PCM separately from the silence padded after a call', () => {
  let now = 0;
  const output: { value: number; missing: boolean }[] = [];
  const audio = createSpanAudio({ now: () => now, pick,
    output: (samples, _calls, missing = false) => output.push({ value: samples[0], missing }) });
  audio.offer(block(0, 10), call('voice', 1));
  audio.offer(block(320, 20), call('voice', 1));
  now = 200;
  audio.tick('mix', true);
  now = 220;
  audio.tick('mix', false);
  expect(output).toEqual([
    { value: 10, missing: false }, { value: 0, missing: true }, { value: 20, missing: false }, { value: 0, missing: false },
  ]);
});

it('plays the next carrier even when its first PCM arrives behind the idle playout cursor', () => {
  let now = 0;
  const output: number[] = [];
  const audio = createSpanAudio({ now: () => now, pick, output: samples => output.push(samples[0]) });
  audio.offer(block(0, 10), call('old', 1));
  for (now = 160; now < 1200; now += 20) audio.tick('mix');
  // The lane is warm but its first decodable frame reached the app 250 ms after capture.
  audio.offer(block(7600, 20), call('next', 2));
  now += 160;
  audio.tick('mix');
  expect(output.filter(Boolean)).toEqual([10, 20]);
});
