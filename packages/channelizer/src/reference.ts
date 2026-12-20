// SPDX-License-Identifier: GPL-3.0-or-later
import { guard, rotation, type CarrierPlan, type Geometry } from '#dsp';
import { Channelizer, type Kernel } from '#stream';

// Scalar double-precision decimation in time; deliberately independent of the SIMD Stockham stages.
function fft(size: number) {
  const cos = Float64Array.from({ length: size }, (_, i) => Math.cos(-2 * Math.PI * i / size));
  const sin = Float64Array.from({ length: size }, (_, i) => Math.sin(-2 * Math.PI * i / size));
  const factors = new Map<number, number>();
  for (let n = size; n > 1;) {
    const radix = [2, 3, 5].find(r => n % r === 0)!;
    factors.set(n, radix);
    n /= radix;
  }
  const work = new Float64Array(10);
  return (input: Float64Array, output: Float64Array) => {
    function transform(n: number, start: number, stride: number, dst: number) {
      if (n === 1) {
        output[2 * dst] = input[2 * start];
        output[2 * dst + 1] = input[2 * start + 1];
        return;
      }
      const radix = factors.get(n)!;
      const m = n / radix;
      for (let i = 0; i < radix; i++) transform(m, start + i * stride, stride * radix, dst + i * m);
      for (let i = 0; i < m; i++) {
        for (let j = 0; j < radix; j++) {
          const index = 2 * (dst + j * m + i);
          work[2 * j] = output[index];
          work[2 * j + 1] = output[index + 1];
        }
        for (let j = 0; j < radix; j++) {
          let re = 0, im = 0;
          const k = i + j * m;
          for (let t = 0; t < radix; t++) {
            const w = (k * t * stride) % size;
            re += work[2 * t] * cos[w] - work[2 * t + 1] * sin[w];
            im += work[2 * t] * sin[w] + work[2 * t + 1] * cos[w];
          }
          output[2 * (dst + k)] = re;
          output[2 * (dst + k) + 1] = im;
        }
      }
    }
    transform(size, 0, 1, 0);
  };
}

function referenceKernel(g: Geometry): Kernel {
  const input = new Float64Array(2 * g.points);
  const spectrum = new Float64Array(input.length);
  const gather = new Float64Array(2 * g.inversePoints);
  const inverse = new Float64Array(gather.length);
  const output = new Float32Array(2 * (g.inversePoints * 4 / 5 + 2 * guard));
  const fftBig = fft(g.points);
  const fftSmall = fft(g.inversePoints);
  return {
    load(data) {
      input.copyWithin(0, data.length);
      const start = input.length - data.length;
      for (let i = 0; i < data.length; i++) input[start + i] = (data[i] - 127.5) / 127.5;
    },
    forward() { fftBig(input, spectrum); },
    extract(plan: CarrierPlan, blockPos: number) {
      for (let j = 0; j < g.inversePoints; j++) {
        const k = plan.bin + (j < g.inversePoints / 2 ? j : j - g.inversePoints);
        const bin = (k + g.points) % g.points;
        gather[2 * j] = spectrum[2 * bin] * plan.mask[j];
        gather[2 * j + 1] = -spectrum[2 * bin + 1] * plan.mask[j];
      }
      fftSmall(gather, inverse);
      const [cycles, step] = rotation(g, plan, blockPos);
      for (let i = 0; i < output.length / 2; i++) {
        const pos = 2 * (g.prefix - guard + i);
        const re = inverse[pos], im = -inverse[pos + 1];
        const angle = 2 * Math.PI * (cycles + i * step);
        output[2 * i] = re * Math.cos(angle) - im * Math.sin(angle);
        output[2 * i + 1] = re * Math.sin(angle) + im * Math.cos(angle);
      }
      return output;
    },
    close() {},
  };
}

export function createReferenceChannelizer() { return new Channelizer(referenceKernel); }
