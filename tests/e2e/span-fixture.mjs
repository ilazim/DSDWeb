// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const span = { centerHz: 600_288_000, controlHz: 600_000_000, voiceHz: 600_150_000, secondHz: 600_400_000, rateHz: 1_152_000 };

/** Synthesize the RTL tap with one DMR control carrier and two overlapping independent voice carriers. */
export function makeSpanFixture(dir) {
  const generator = resolve('packages/engine/dist/test/dsd-web-dmr-fixture.cjs');
  const command = (...args) => execFileSync(process.execPath, [generator, ...args], { cwd: dir, timeout: 10_000 });
  for (const file of ['dual.wav', 'single.wav']) rmSync(join(dir, file), { force: true });
  command('span');
  command('-t', '3', '-o', 'dual.wav', '--s1', 'voice', '--s2', 'voice', '--pulse', 'rc');
  command('-t', '3', '-o', 'single.wav', '--s1', 'voice', '--s2', 'idle', '--pulse', 'rc', '--tg', '102', '--src', '1003');

  const factor = span.rateHz / 48_000;
  const samples = 4 * span.rateHz;
  const iq = new Float32Array(samples * 2);
  function add(name, frequency, at) {
    const wav = readFileSync(join(dir, name));
    const start = wav.indexOf('data', 12) + 8;
    const end = wav.readUInt32LE(start - 4) / 2 - 1;
    const angular = 2 * Math.PI / span.rateHz;
    let phase = 0;
    for (let i = 0; i < Math.min(end * factor, samples - at); i++) {
      const sample = Math.floor(i / factor);
      const fraction = (i % factor) / factor;
      const a = wav.readInt16LE(start + 2 * sample);
      const b = wav.readInt16LE(start + 2 * sample + 2);
      phase += angular * (frequency - span.centerHz + 1944 / 9000 * (a + (b - a) * fraction));
      const index = 2 * (at + i);
      iq[index] += 0.26 * Math.cos(phase);
      iq[index + 1] += 0.26 * Math.sin(phase);
    }
  }
  add('control.wav', span.controlHz, 0);
  add('dual.wav', span.voiceHz, span.rateHz / 2);
  add('single.wav', span.secondHz, span.rateHz / 2);
  writeFileSync(join(dir, 'dmr-span.cu8'), Uint8Array.from(iq, value => Math.round(127.5 + 127.5 * value)));
}
