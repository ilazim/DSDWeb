// SPDX-License-Identifier: GPL-3.0-or-later
export const outputRate = 48_000;
export const guard = 16;
const tau = 2 * Math.PI;

export function geometry(rateHz: number) {
  if (!(rateHz >= 1_023_992 && rateHz <= 2_400_008)) throw new RangeError('Unsupported channelizer sample rate');
  // The tuner can return a rate slightly different from the request. Keep the nominal FFT size
  // but use the applied rate for frequency and sample clocks, including the final resampler.
  const nominal = [1_024_000, 1_536_000, 1_920_000, 2_048_000, 2_400_000].find(rate => Math.abs(rate - rateHz) <= 8);
  let points = nominal ? nominal / 40 : 0;
  if (!points) {
    const target = rateHz / 40;
    for (let n = 25_600; n <= 60_000; n += 10) {
      if (points && Math.abs(n - target) >= Math.abs(points - target)) continue;
      let remaining = n;
      for (const factor of [2, 3, 5]) while (remaining % factor === 0) remaining /= factor;
      if (remaining === 1) points = n;
    }
  }
  const inversePoints = nominal === 1_024_000 || nominal === 2_048_000 || (!nominal && rateHz * 1200 !== outputRate * points)
    ? 1600 : 1200;
  return {
    points, inversePoints, hop: points * 4 / 5, prefix: inversePoints / 10,
    binHz: rateHz / points, inverseRate: rateHz / points * inversePoints, rateHz,
  };
}

export type Geometry = ReturnType<typeof geometry>;

function i0(x: number) {
  let sum = 1, term = 1;
  for (let k = 1; k <= 20; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

function sinc(x: number) { return x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x); }

export function carrierPlan(g: Geometry, offsetHz: number) {
  if (!Number.isFinite(offsetHz) || Math.abs(offsetHz) + 12_500 > g.rateHz / 2) {
    throw new RangeError('Carrier outside the captured spectrum');
  }
  const bin = Math.round(offsetHz / g.binHz);
  const residualHz = offsetHz - bin * g.binHz;
  const mask = new Float32Array(g.inversePoints);
  const cutoff = 2 * 7_700 / g.inverseRate;
  const radius = Math.min(g.prefix - guard, Math.floor(0.0019 * g.inverseRate));
  const beta = 8.96;
  const windowScale = i0(beta);
  const taps = Float64Array.from({ length: radius + 1 }, (_, i) =>
    cutoff * sinc(cutoff * i) * i0(beta * Math.sqrt(1 - (i / radius) ** 2)) / windowScale);
  const gain = 2 * taps.reduce((sum, tap) => sum + tap, 0) - taps[0];
  for (let j = 0; j < mask.length; j++) {
    const k = j < mask.length / 2 ? j : j - mask.length;
    const angle = tau * (k * g.binHz - residualHz) / g.inverseRate;
    let response = taps[0];
    for (let i = 1; i <= radius; i++) response += 2 * taps[i] * Math.cos(angle * i);
    mask[j] = response / (gain * g.points);
  }
  return { bin, residualHz, mask };
}

export type CarrierPlan = ReturnType<typeof carrierPlan>;

export function rotation(g: Geometry, plan: CarrierPlan, blockPos: number): [number, number] {
  // Gather removes the integer-bin rotation relative to the start of this FFT. Restore a
  // common epoch phase and mix the remaining fractional bin, including the discarded prefix.
  const step = -plan.residualHz / g.inverseRate;
  const cycles = -plan.bin * (blockPos % g.points) / g.points
    - plan.residualHz * (blockPos / g.rateHz) + step * (g.prefix - guard);
  return [cycles % 1, step];
}

const phases = 128;
const radius = 12;
const width = 2 * radius + 1;

export function resampler(g: Geometry) {
  const cutoff = 2 * 17_000 / g.inverseRate;
  const weights = new Float64Array((phases + 1) * width);
  for (let phase = 0; phase <= phases; phase++) {
    let gain = 0;
    const offset = phase * width;
    for (let j = 0; j < width; j++) {
      const x = j - radius - phase / phases;
      const angle = Math.PI * x / (radius + 1);
      const w = cutoff * sinc(cutoff * x) * (0.42 + 0.5 * Math.cos(angle) + 0.08 * Math.cos(2 * angle));
      weights[offset + j] = w;
      gain += w;
    }
    for (let j = 0; j < width; j++) weights[offset + j] /= gain;
  }

  return (input: Float32Array, blockPos: number, output: Float32Array) => {
    const validStart = blockPos + g.points / 10;
    const samplePos = Math.ceil(validStart * outputRate / g.rateHz);
    const count = Math.ceil((validStart + g.hop) * outputRate / g.rateHz) - samplePos;
    const start = guard + (samplePos - validStart * outputRate / g.rateHz) * g.inverseRate / outputRate;
    if (g.inverseRate === outputRate && start === guard) {
      output.set(input.subarray(2 * guard, 2 * (guard + count)));
      return { samplePos, count };
    }
    for (let i = 0; i < count; i++) {
      const time = start + i * g.inverseRate / outputRate;
      const base = Math.floor(time);
      const phase = (time - base) * phases;
      const phaseIndex = Math.floor(phase);
      const mix = phase - phaseIndex;
      let re = 0, im = 0;
      for (let j = 0; j < width; j++) {
        const a = weights[phaseIndex * width + j], b = weights[(phaseIndex + 1) * width + j];
        const w = a + mix * (b - a);
        const pos = 2 * (base - radius + j);
        re += input[pos] * w;
        im += input[pos + 1] * w;
      }
      output[2 * i] = re;
      output[2 * i + 1] = im;
    }
    return { samplePos, count };
  };
}
