// SPDX-License-Identifier: GPL-3.0-or-later
/** The decoder owns this ring's lifetime; exactly one channelizer producer may write to it. */
export interface ComplexRing {
  memory: SharedArrayBuffer;
  pointer: number;
}

export interface ComplexBlock {
  /** 960 interleaved, centered CF32 I/Q pairs at 48 kHz. */
  samples: Float32Array;
  /** First sample on the capture clock, in 48 kHz complex pairs. */
  samplePos: number;
  generation: number;
  gap?: boolean;
}

const header = { read: 0, write: 1, wake: 2, closed: 3, request: 4, ready: 5, seedHi: 6, seedLo: 7, drops: 9 } as const;
const headerWords = 10;
const blockWords = 4;
const capacity = 32;
export const complexBlockSamples = 960;
const floats = 2 * complexBlockSamples;

export function openComplexRing({ memory, pointer }: ComplexRing) {
  const words = new Int32Array(memory, pointer, headerWords);
  let gap = false;
  let lastGeneration = 0;
  let nextPosition: number | undefined;
  function wake() {
    Atomics.add(words, header.wake, 1);
    Atomics.notify(words, header.wake);
  }
  function generation() { return Atomics.load(words, header.ready) >>> 0; }
  return {
    get generation() { return generation(); },
    droppedBlocks: () => Atomics.load(words, header.drops) >>> 0,
    request(nextGeneration: number, seed = 0) {
      if (!Number.isInteger(nextGeneration) || nextGeneration <= generation() || nextGeneration > 0xffffffff) {
        throw new RangeError('Use an increasing nonzero voice assignment generation');
      }
      if (!Number.isSafeInteger(seed) || seed < 0 || seed >= 2 ** 44) throw new RangeError('Invalid P25 Phase 2 seed');
      if (Atomics.load(words, header.closed)) throw new Error('Complex input is closed');
      if (Atomics.load(words, header.request) !== Atomics.load(words, header.ready)) {
        throw new Error('A voice assignment is already pending');
      }
      Atomics.store(words, header.seedHi, Math.floor(seed / 2 ** 32));
      Atomics.store(words, header.seedLo, seed);
      Atomics.store(words, header.request, nextGeneration);
      wake();
    },
    write(block: ComplexBlock): boolean {
      if (block.samples.length !== floats || !Number.isSafeInteger(block.samplePos) || block.samplePos < 0) {
        throw new RangeError('Expected 960 complex pairs and a nonnegative sample position');
      }
      if (!block.generation || Atomics.load(words, header.closed) || block.generation !== generation()
          || block.generation !== (Atomics.load(words, header.request) >>> 0)) return false;
      if (lastGeneration !== block.generation) {
        lastGeneration = block.generation;
        nextPosition = undefined;
        gap = false;
      }
      const write = Atomics.load(words, header.write) >>> 0;
      const read = Atomics.load(words, header.read) >>> 0;
      if (((write - read) >>> 0) >= capacity) {
        Atomics.add(words, header.drops, 1);
        gap = true;
        return false;
      }
      const offset = pointer + 4 * (headerWords + (write % capacity) * (blockWords + floats));
      const metadata = new Uint32Array(memory, offset, blockWords);
      metadata[0] = block.samplePos;
      metadata[1] = Math.floor(block.samplePos / 2 ** 32);
      metadata[2] = Number(gap || block.gap || (nextPosition !== undefined && nextPosition !== block.samplePos));
      metadata[3] = block.generation;
      new Float32Array(memory, offset + 4 * blockWords, floats).set(block.samples);
      Atomics.store(words, header.write, write + 1);
      wake();
      nextPosition = block.samplePos + complexBlockSamples;
      gap = false;
      return true;
    },
    close() {
      Atomics.store(words, header.closed, 1);
      wake();
    },
  };
}
