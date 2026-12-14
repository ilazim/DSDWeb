// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from 'vitest';
import { createPcmRing, pcmHeader, writePcm } from './pcm-ring';

test('ring drops the oldest frames and preserves stereo even as cursors wrap', () => {
  const ring = createPcmRing(2);
  const { header, frames } = ring;
  const start = 0x7fffffff;
  Atomics.store(header, pcmHeader.read, start - frames.length);
  Atomics.store(header, pcmHeader.write, start);

  writePcm(ring, new Uint8Array([0x34, 0x12, 0xcc, 0xed, 0x00, 0x80, 0xff, 0x7f]));

  expect(Atomics.load(header, pcmHeader.read)).toBe(start - frames.length + 2);
  expect(Atomics.load(header, pcmHeader.overrun)).toBe(2);
  expect(Atomics.load(header, pcmHeader.write)).toBe((start + 2) | 0);
  expect(Atomics.load(frames, frames.length - 1)).toBe(0xedcc1234 | 0);
  expect(Atomics.load(frames, 0)).toBe(0x7fff8000);
});
