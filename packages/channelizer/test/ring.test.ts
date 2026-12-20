// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { createRing, ringReader, ringWriter } from '@dsdweb/channelizer/ring';

it('drops whole incoming blocks across uint32 wrap, then signals the gap on the next surviving block', async () => {
  const ring = createRing('cu8', 2, 3);
  new Int32Array(ring.memory).set([-1, -1]); // read and write both on the last uint32 slot before wrap
  const writer = ringWriter(ring);
  const reader = ringReader(ring);
  const info = { rateHz: 1_920_000, centerHz: 101_000_000, epoch: 8, gap: false };
  const write = (samplePos: number) => writer.write(Uint8Array.of(samplePos, 255), { ...info, samplePos });
  const seen: unknown[] = [];
  const read = () => reader.read((data, metadata) => seen.push([Array.from(data), metadata]));
  expect(write(1)).toBe(true);
  expect(write(2)).toBe(true);
  expect(write(3)).toBe(false);
  expect(read()).toBe(true);
  expect(write(4)).toBe(true);
  expect(read()).toBe(true);
  expect(read()).toBe(true);
  expect(read()).toBe(false);
  expect(seen).toEqual([1, 2, 4].map(samplePos => [[samplePos, 255], {
    ...info, samplePos, generation: 0, gap: samplePos === 4,
  }]));
  expect(reader.droppedSamples).toBe(1);
  expect(reader.discontinuities).toBe(1);
  const waiting = reader.wait();
  writer.close();
  await waiting;
  expect(reader.closed).toBe(true);
  expect(write(5)).toBe(false);
});
