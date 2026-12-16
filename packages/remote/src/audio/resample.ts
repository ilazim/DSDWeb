// SPDX-License-Identifier: GPL-3.0-or-later
import { outputRate } from './sink';

export const inputRate = 8000;
const ratio = outputRate / inputRate;

/**
 * Signed 16-bit little-endian PCM at 8 kHz (mono, or interleaved stereo averaged to mono) to mono float at 48 kHz,
 * by linear interpolation. This runs once per block for all clients; the result is shared read-only.
 */
export class Resampler {
  #previous = 0;

  process(bytes: Uint8Array, channels: 1 | 2): Float32Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = Math.floor(bytes.byteLength / (channels * 2));
    return this.#interpolate(count, (i) => {
      const left = view.getInt16(i * channels * 2, true);
      return channels === 2 ? (left + view.getInt16(i * 4 + 2, true)) / 2 : left;
    });
  }

  processMono(samples: Int16Array): Float32Array {
    return this.#interpolate(samples.length, (i) => samples[i]!);
  }

  #interpolate(count: number, sampleAt: (i: number) => number): Float32Array {
    const out = new Float32Array(count * ratio);
    let previous = this.#previous;
    for (let i = 0; i < count; i++) {
      const current = sampleAt(i) / 32768;
      const step = (current - previous) / ratio;
      for (let k = 1; k <= ratio; k++) out[i * ratio + k - 1] = previous + step * k;
      previous = current;
    }
    this.#previous = previous;
    return out;
  }

  reset() { this.#previous = 0; }
}
