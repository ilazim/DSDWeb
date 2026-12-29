// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replay, results } from '../node-engine.mjs';
import { makeSpanFixture } from './span-fixture.mjs';

export default function makeWavs() {
  const directory = join(results, 'wav');
  mkdirSync(directory, { recursive: true });
  // See upstream tools/build_iq_fixtures.py for the off-air P25 and synthetic DMR sources.
  for (const [fixture, mode] of [['p25p1_c4fm_vc', '-f1'], ['dmr_voice_synth', '-fs']]) {
    const path = join(directory, `${fixture}.wav`);
    rmSync(path, { force: true });
    replay(`wav-${fixture}`, fixture, [mode, '-o', 'null', '-6', path]);
    const wav = readFileSync(path);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.ok(wav.length > 44, `${fixture}: no discriminator samples`);
  }
  makeSpanFixture(directory);
  makeSpanFixture(directory, { long: true });
  makeSpanFixture(directory, { next: true });
  makeSpanFixture(directory, { fixed: true, long: true });
  // A key made for this run only. It reaches the specs through the environment and is never written to a file or printed.
  process.env.DSDWEB_E2E_AES_KEY = randomBytes(32).toString('hex');
  makeSpanFixture(directory, { long: true, aesKey: process.env.DSDWEB_E2E_AES_KEY });
}
