// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWasmChannelizer, geometry, outputRate } from '@dsdweb/channelizer';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = join(root, 'third_party/dsd-neo/tests/fixtures/iq');
const original = JSON.parse(readFileSync(join(fixtures, 'p25p1_c4fm_vc.iq.json'), 'utf8'));
assert.equal(original.sample_format, 'cu8');
assert.equal(original.sample_rate_hz, outputRate);
assert.equal(original.fs4_shift_enabled, false);
const input = readFileSync(join(fixtures, original.data_file));
const rateHz = 1_920_000;
const offsetHz = 101_537;
const centerHz = original.capture_center_frequency_hz - offsetHz;
const ratio = rateHz / outputRate;
const radius = 16;
const tau = 2 * Math.PI;

// The fixture is native-rate, already centred at 48 kHz. Band-limit and interpolate it to the
// RTL rate, then shift to a non-bin RF offset before re-quantizing to CU8 like the USB tap.
const sinc = x => x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
const interpolate = Array.from({ length: ratio }, (_, phase) => {
  const taps = Float64Array.from({ length: 2 * radius + 1 }, (_, j) => {
    const x = j - radius - phase / ratio;
    return sinc(x) * (0.5 + 0.5 * Math.cos(Math.PI * x / (radius + 1)));
  });
  const gain = taps.reduce((sum, tap) => sum + tap, 0);
  return taps.map(tap => tap / gain);
});
const wasm = readFileSync(new URL('../dist/channelizer.wasm', import.meta.url));
const dsp = createWasmChannelizer(wasm);
dsp.setSource({ rateHz, centerHz, epoch: 1 });
const pieces = [];
dsp.addCarrier(centerHz + offsetHz, ({ data }) => pieces.push(data.slice()));
const g = geometry(rateHz);
const buf = new Uint8Array(2 * g.hop);
const front = g.hop / ratio;
const samples = (front * 2 + input.length / 2) * ratio;
for (let pos = 0; pos < samples; pos += g.hop) {
  const count = Math.min(g.hop, samples - pos);
  for (let i = 0; i < count; i++) {
    const n = pos + i;
    const base = Math.floor(n / ratio) - front;
    const taps = interpolate[n % ratio];
    let re = 0, im = 0;
    for (let j = 0; j < taps.length; j++) {
      const k = 2 * (base + j - radius);
      if (k < 0 || k >= input.length) continue;
      re += taps[j] * (input[k] - 127.5);
      im += taps[j] * (input[k + 1] - 127.5);
    }
    const angle = tau * offsetHz * n / rateHz;
    const c = Math.cos(angle) * 0.65, s = Math.sin(angle) * 0.65;
    buf[2 * i] = Math.round(127.5 + re * c - im * s);
    buf[2 * i + 1] = Math.round(127.5 + im * c + re * s);
  }
  dsp.push({ data: buf.subarray(0, count * 2), samplePos: pos });
}
dsp.close();

// Integrate the complex periodograms (Hann windows with no intermixing of I and Q).
let totalPower = 0, inBandPower = 0;
const length = 240;
for (const piece of pieces) {
  for (let start = 0; start + length <= piece.length / 2; start += length) {
    for (let k = -length / 2; k < length / 2; k++) {
      let re = 0, im = 0;
      for (let j = 0; j < length; j++) {
        const n = 2 * (start + j);
        const w = 0.5 - 0.5 * Math.cos(tau * j / length);
        const angle = tau * k * j / length;
        const c = w * Math.cos(angle), s = w * Math.sin(angle);
        re += piece[n] * c + piece[n + 1] * s;
        im += piece[n + 1] * c - piece[n] * s;
      }
      const power = re * re + im * im;
      totalPower += power;
      if (Math.abs(k * outputRate / length) <= 6_000) inBandPower += power;
    }
  }
}
const fraction = inBandPower / totalPower;
assert.ok(fraction > 0.95, `expected >95% power inside ±6 kHz: ${fraction}`);

const path = join(root, 'build', 'test-results', 'p25p1_c4fm_vc-channelized.cf32');
mkdirSync(dirname(path), { recursive: true });
const data = Buffer.concat(pieces.map(piece => {
  const bytes = Buffer.alloc(piece.byteLength);
  for (let i = 0; i < piece.length; i++) bytes.writeFloatLE(piece[i], i * 4);
  return bytes;
}));
writeFileSync(path, data);
const metadata = {
  ...original, sample_format: 'cf32', endianness: 'little',
  capture_stage: 'post_driver_cf32_pre_ring',
  data_file: 'p25p1_c4fm_vc-channelized.cf32', data_bytes: data.length,
  notes: `P25 Phase 1 C4FM voice fixture shifted by +${offsetHz} Hz at ${rateHz} S/s, then channelized to 48 kS/s.`,
};
writeFileSync(`${path}.json`, `${JSON.stringify(metadata, null, 2)}\n`);
console.log(`${path}: ${data.length / 8} samples; ${(fraction * 100).toFixed(3)}% of power within ±6 kHz`);
