// SPDX-License-Identifier: GPL-3.0-or-later
import { complexBlockSamples, openComplexRing, type ComplexRing } from '@dsdweb/shared/complex-ring';
import type { OutputBlock } from '#stream';

/** Reblock continuous 48 kHz I/Q for the decoder. Never join fragments across a capture gap or epoch. */
export function decoderSink(ring: ComplexRing, epoch: number, generation: number) {
  const writer = openComplexRing(ring);
  const samples = new Float32Array(2 * complexBlockSamples);
  let used = 0;
  let start = 0;
  let nextPos: number | undefined;
  let gap = true;

  return (block: OutputBlock) => {
    if (block.epoch !== epoch || block.generation !== generation) return;
    if (block.gap || block.samplePos !== nextPos) {
      used = 0;
      gap = true;
    }
    nextPos = block.samplePos + block.data.length / 2;
    for (let offset = 0; offset < block.data.length;) {
      if (!used) start = block.samplePos + offset / 2;
      const length = Math.min(samples.length - used, block.data.length - offset);
      samples.set(block.data.subarray(offset, offset + length), used);
      used += length;
      offset += length;
      if (used === samples.length) {
        gap = !writer.write({ samples, samplePos: start, generation, gap });
        used = 0;
      }
    }
  };
}
