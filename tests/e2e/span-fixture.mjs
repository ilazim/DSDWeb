// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const span = { centerHz: 600_288_000, controlHz: 600_000_000, voiceHz: 600_150_000, secondHz: 600_400_000, rateHz: 1_152_000 };

/** Synthesize the RTL tap with one DMR control carrier and two overlapping independent voice carriers. */
export function makeSpanFixture(dir, { long = false, aesKey } = {}) {
  const generator = resolve('packages/engine/dist/test/dsd-web-dmr-fixture.cjs');
  const command = (...args) => execFileSync(process.execPath, [generator, ...args], { cwd: dir, timeout: 10_000 });
  for (const file of ['dual.wav', 'single.wav']) rmSync(join(dir, file), { force: true });
  // A longer call gives cold voice workers time to start while the control channel and both calls are still on air.
  const voiceSeconds = long ? '7' : '3';
  // With `aesKey` (64 hex digits, made by the caller for this run) every voice slot is AES-256 encrypted: the dual carrier's slots
  // use key ids 7 and 8 and the single carrier key id 20, so a keyring can hold some of them and not the others.
  const encrypted = (kid) => aesKey ? ['--alg', 'aes256', '--key', aesKey, '--kid', String(kid)] : [];
  command('span');
  command('-t', voiceSeconds, '-o', 'dual.wav', '--s1', 'voice', '--s2', 'voice', '--pulse', 'rc', ...encrypted(7));
  command('-t', voiceSeconds, '-o', 'single.wav', '--s1', 'voice', '--s2', 'idle', '--pulse', 'rc', '--tg', '102', '--src', '1003', ...encrypted(20));

  const factor = span.rateHz / 48_000;
  const samples = (long ? 8 : 4) * span.rateHz;
  const iq = new Float32Array(samples * 2);
  function add(name, frequency, at) {
    const wav = readFileSync(join(dir, name));
    const start = wav.indexOf('data', 12) + 8;
    const end = wav.readUInt32LE(start - 4) / 2 - 1;
    const angular = 2 * Math.PI / span.rateHz;
    let phase = 0;
    const count = Math.min(end * factor, samples - at);
    for (let i = 0; i < count; i++) {
      const sample = Math.floor(i / factor);
      const fraction = (i % factor) / factor;
      const a = wav.readInt16LE(start + 2 * sample);
      const b = wav.readInt16LE(start + 2 * sample + 2);
      phase += angular * (frequency - span.centerHz + 1944 / 9000 * (a + (b - a) * fraction));
      const index = 2 * (at + i);
      iq[index] += 0.26 * Math.cos(phase);
      iq[index + 1] += 0.26 * Math.sin(phase);
    }
    return count;
  }
  const controlSamples = add('control.wav', span.controlHz, 0);
  if (long) {
    for (let at = controlSamples; at < samples; at += controlSamples) add('control.wav', span.controlHz, at);
  }
  add('dual.wav', span.voiceHz, span.rateHz / 2);
  add('single.wav', span.secondHz, span.rateHz / 2);
  writeFileSync(join(dir, `${aesKey ? 'enc-' : ''}${long ? 'dmr-span-long.cu8' : 'dmr-span.cu8'}`), Uint8Array.from(iq, value => Math.round(127.5 + 127.5 * value)));
}
