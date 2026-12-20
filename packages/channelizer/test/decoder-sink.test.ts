// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { decoderSink } from '../src/decoder-sink';

const blockWords = 4 + 1920;
const makeRing = () => {
  const memory = new SharedArrayBuffer(4 * (10 + 32 * blockWords));
  const header = new Int32Array(memory, 0, 10);
  header[4] = header[5] = 9; // The decoder has acknowledged generation 9.
  return { memory, header, sink: decoderSink({ memory, pointer: 0 }, 7, 9) };
};

it('packs variable CF32 blocks into the decoder ring without losing position or joining gaps', () => {
  const { memory, header, sink } = makeRing();
  const send = (pairs: number, samplePos: number, value: number, gap = false, epoch = 7, generation = 9) => {
    sink({ data: new Float32Array(pairs * 2).fill(value), samplePos, epoch, gap, generation });
  };
  const pos = 2 ** 32 + 100;
  send(600, pos, 1);
  send(500, pos + 600, 2);
  expect(header[1]).toBe(1);
  expect([...new Uint32Array(memory, 40, 4)]).toEqual([100, 1, 1, 9]);
  expect([...new Float32Array(memory, 56, 1920)]).toEqual([...new Array(1200).fill(1), ...new Array(720).fill(2)]);
  send(820, pos + 1100, 3);
  expect([...new Uint32Array(memory, 40 + 4 * blockWords, 4)]).toEqual([1060, 1, 0, 9]);
  send(600, pos + 1920, 4);
  send(960, pos + 2520, 5, false, 8);
  send(960, pos + 2520, 5, false, 7, 8);
  expect(header[1]).toBe(2);
  send(960, pos + 3000, 6, true);
  expect([...new Uint32Array(memory, 40 + 8 * blockWords, 4)]).toEqual([3100, 1, 1, 9]);
  expect(new Float32Array(memory, 56 + 8 * blockWords, 1920).every(value => value === 6)).toBe(true);
});

it('marks the next block discontinuous after the decoder ring fills', () => {
  const { memory, header, sink } = makeRing();
  const data = new Float32Array(1920);
  for (let i = 0; i < 33; i++) sink({ data, samplePos: i * 960, epoch: 7, generation: 9, gap: false });
  expect(header[1]).toBe(32);
  expect(header[9]).toBe(1);
  Atomics.store(header, 0, 1);
  sink({ data, samplePos: 33 * 960, epoch: 7, generation: 9, gap: false });
  expect(header[1]).toBe(33);
  expect([...new Uint32Array(memory, 40, 4)]).toEqual([33 * 960, 0, 1, 9]);
});
