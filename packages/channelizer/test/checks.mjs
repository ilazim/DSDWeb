// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { geometry, outputRate } from '@dsdweb/channelizer';

const centerHz = 851_000_000;
const rates = [1_024_000, 1_536_000, 1_920_000, 2_048_000, 2_400_000];
const twoPi = 2 * Math.PI;
const db = amplitude => 20 * Math.log10(amplitude);

function makeCu8(rate, count, components, position = 0) {
  const data = new Uint8Array(2 * count);
  for (let i = 0; i < count; i++) {
    let re = 0, im = 0;
    const time = (i + position) / rate;
    for (const [hz, gain, phase] of components) {
      const angle = twoPi * hz * time + (phase?.(time) ?? 0);
      re += gain * Math.cos(angle);
      im += gain * Math.sin(angle);
    }
    data[2 * i] = Math.round((re + 1) * 127.5);
    data[2 * i + 1] = Math.round((im + 1) * 127.5);
  }
  return data;
}

function run(make, rateHz, offsets, input, samplePos = 0) {
  const dsp = make();
  dsp.setSource({ rateHz, centerHz, epoch: 7 });
  const blocks = offsets.map((offset, generation) => {
    const captured = [];
    dsp.addCarrier(centerHz + offset, b => captured.push({ ...b, data: b.data.slice() }), generation);
    return captured;
  });
  for (let i = 0; i < input.length; i += 19_778) {
    dsp.push({ samplePos: samplePos + i / 2, data: input.subarray(i, i + 19_778) });
  }
  dsp.close();
  for (const [generation, lane] of blocks.entries()) {
    assert.ok(lane.length > 1);
    for (const [i, b] of lane.entries()) {
      assert.equal(b.epoch, 7);
      assert.equal(b.generation, generation);
      assert.equal(b.gap, i === 0);
      if (i) assert.equal(b.samplePos, lane[i - 1].samplePos + lane[i - 1].data.length / 2);
    }
  }
  return blocks;
}

function phasor(lane, hz) {
  let re = 0, im = 0, count = 0;
  for (const { data, samplePos } of lane) {
    for (let i = 0; i < data.length / 2; i++) {
      const angle = twoPi * hz * (samplePos + i) / outputRate;
      const c = Math.cos(angle), s = Math.sin(angle);
      re += data[i * 2] * c + data[i * 2 + 1] * s;
      im += data[i * 2 + 1] * c - data[i * 2] * s;
      count++;
    }
  }
  return { amplitude: Math.hypot(re, im) / count, phase: Math.atan2(im, re) };
}

function distance(a, b) { return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))); }

export function checkGeometryAndTones(make) {
  let frequencyError = 0, seamError = 0, phaseError = 0;
  for (const rate of [...rates, 1_234_567, 2_047_999.8]) {
    const g = geometry(rate);
    const offset = Math.floor(rate * 0.4 - 12_500) - 7.3;
    for (const carrier of [Math.ceil(offset / 40) * 40 - 20.1, -offset]) {
      const samplePos = 47;
      const tone = 3_563.25;
      const input = makeCu8(rate, g.points + 3 * g.hop, [[carrier + tone, 0.76]], samplePos);
      const [lane] = run(make, rate, [carrier], input, samplePos);
      assert.equal(lane[0].samplePos, Math.ceil((samplePos + g.points / 10) * outputRate / rate));
      const first = phasor([lane[0]], tone);
      const last = phasor([lane.at(-1)], tone);
      assert.ok(Math.abs(first.amplitude - 0.76) < 0.003, `gain at ${rate}/${carrier}: ${first.amplitude}`);
      phaseError = Math.max(phaseError, distance(first.phase, 0));
      frequencyError = Math.max(frequencyError, distance(first.phase, last.phase) * outputRate / (twoPi * (lane.at(-1).samplePos - lane[0].samplePos)));
      for (const [i, { data }] of lane.entries()) {
        if (!i) continue;
        const prev = lane[i - 1].data;
        const phase = Math.atan2(data[1], data[0]) - Math.atan2(prev.at(-1), prev.at(-2));
        seamError = Math.max(seamError, distance(phase, twoPi * tone / outputRate));
      }
    }
  }
  assert.ok(phaseError < 0.002, `absolute phase error ${phaseError} rad`);
  assert.ok(frequencyError < 0.025, `frequency error ${frequencyError} Hz`);
  assert.ok(seamError < 0.004, `seam error ${seamError} rad`);
  return { frequencyError, seamError, phaseError };
}

export function checkFiltering(make) {
  let ripple = 0, rejection = Infinity;
  for (const rate of [1_024_000, 1_920_000, 2_048_000, 2_400_000]) {
    const g = geometry(rate);
    const carrier = 190_020;
    const levels = [];
    for (const tone of [-6000, -5000, -3500, -1800, 0, 1500, 3400, 4800, 6000]) {
      const [lane] = run(make, rate, [carrier], makeCu8(rate, g.points + g.hop, [[carrier + tone, 0.82]]));
      levels.push(db(phasor(lane, tone).amplitude));
    }
    ripple = Math.max(ripple, Math.max(...levels) - Math.min(...levels));
    // A stopband tone folds to -23 kHz at 48 kHz; RMS also counts all other leakage.
    const [stop] = run(make, rate, [carrier], makeCu8(rate, g.points + g.hop, [[carrier + 25_000, 0.82]]));
    let squares = 0, count = 0;
    for (const { data } of stop) {
      for (const sample of data) squares += sample ** 2;
      count += data.length / 2;
    }
    rejection = Math.min(rejection, -db(Math.sqrt(squares / count) / 0.82));
  }
  assert.ok(ripple <= 0.5, `ripple ${ripple} dB`);
  assert.ok(rejection >= 60, `25 kHz rejection ${rejection} dB`);
  return { ripple, rejection };
}

export function checkModulation(reference, wasm) {
  const rate = 2_048_000;
  const g = geometry(rate);
  const count = g.points + 3 * g.hop;
  const carriers = [-263_679.8, -251_179.8];
  // Continuous-phase four-level FSK, with smoothed symbol transitions. Integrate the instantaneous
  // frequency analytically, and use a different symbol pattern on the second carrier.
  function modulation(pattern) {
    const cycle = pattern.reduce((sum, value) => sum + value, 0);
    return time => {
      const t = time * 4_800;
      const period = Math.floor(t / pattern.length);
      const index = Math.floor(t) % pattern.length;
      const x = t % 1;
      const a = pattern[index], b = pattern[(index + 1) % pattern.length];
      const value = period * cycle + pattern.slice(0, index).reduce((sum, v, j) => sum + (v + pattern[j + 1]) / 2, 0);
      return twoPi * 600 / 4_800 * (value + a * x + (b - a) * (x / 2 - Math.sin(Math.PI * x) / (2 * Math.PI)));
    };
  }
  const waveforms = carriers.map((carrier, i) => [carrier + 41, 0.38, modulation(i ? [1, -1, 3, -3] : [-3, 1, 3, -1, 1, -1])]);
  const input = makeCu8(rate, count, waveforms);
  const results = run(reference, rate, carriers, input);
  const actual = run(wasm, rate, carriers, input);
  let maxDifference = 0, interference = 0;
  for (const [lane, expected] of results.entries()) {
    const [solo] = run(reference, rate, [carriers[lane]], makeCu8(rate, count, [waveforms[lane]]));
    let energy = 0, difference = 0;
    for (const [i, { data }] of expected.entries()) {
      for (let j = 0; j < data.length; j++) {
        maxDifference = Math.max(maxDifference, Math.abs(data[j] - actual[lane][i].data[j]));
        difference += (data[j] - solo[i].data[j]) ** 2;
        energy += solo[i].data[j] ** 2;
      }
    }
    interference = Math.max(interference, Math.sqrt(difference / energy));
  }
  assert.ok(maxDifference < 0.000_03, `WASM/reference max difference ${maxDifference}`);
  assert.ok(db(interference) < -33, `adjacent-channel RMS error ${db(interference)} dBc`);
  return { maxDifference, adjacentErrorDb: db(interference) };
}

export function checkResetAndJoin(make) {
  const rateHz = 1_024_000;
  const g = geometry(rateHz);
  const dsp = make();
  const data = new Uint8Array(g.points * 2).fill(128);
  const collect = blocks => b => blocks.push({ ...b, data: b.data.slice() });
  const a = [], b = [];
  dsp.setSource({ rateHz, centerHz, epoch: 3 });
  dsp.addCarrier(centerHz, collect(a), 4);
  dsp.push({ samplePos: 0, data });
  dsp.addCarrier(centerHz + 12_500, collect(b), 5);
  assert.equal(b[0]?.samplePos, a[0]?.samplePos);
  dsp.removeCarrier(centerHz + 12_500);
  dsp.push({ samplePos: g.points, data: data.subarray(0, g.hop * 2) });
  assert.equal(b.length, 1);
  assert.equal(a[1].gap, false);
  dsp.push({ samplePos: g.points + g.hop + 10, data });
  assert.equal(a[2].gap, true);
  dsp.setSource({ rateHz, centerHz: centerHz + 20, epoch: 4 });
  dsp.push({ samplePos: 0, data });
  assert.deepEqual({ epoch: a[3].epoch, gap: a[3].gap, generation: a[3].generation }, { epoch: 4, gap: true, generation: 4 });
  dsp.close();
}
