// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { replay, results, runDecoder } from './node-engine.mjs';

// Same modes, regexes and minimum matches as spikes/engine/run-fixtures.mjs.
const cases = [
  ['P25 Phase 1 C4FM voice', 'p25p1_c4fm_vc', '-f1', /Group Voice Channel User/g, 1],
  ['P25 Phase 1 C4FM voice (IMBE)', 'p25p1_c4fm_no_hdu_synth', '-f1 -Z', /IMBE [0-9A-F]+ err = \[0\] \[0\]/g, 108],
  ['P25 Phase 1 C4FM control', 'p25p1_c4fm_cc', '-f1', /NAC\/CC: 140/g, 1],
  ['P25 Phase 1 CQPSK voice', 'p25p1_cqpsk_vc', '-f1 -mq', /Group Voice Channel User/g, 1],
  ['P25 Phase 2 control', 'p25p2_cc', '-f2', /P25p2 scrambling code recovered: WACN BEE00 SYSID 164 NAC 161/g, 1],
  ['DMR voice', 'dmr_voice_synth', '-fs', /Color Code=02 \| VC6/g, 1],
  ['DMR Tier III control', 'dmr_t3_cc', '-fs', /Color Code=01 \| CSBK/g, 1],
  ['NXDN48', 'nxdn48', '-fi', /Src=901/g, 1],
  ['NXDN96', 'nxdn96', '-fn', /RAN 00/g, 1],
  ['D-STAR (AMBE)', 'dstar', '-fd -Z', /AMBE F709018E901180 err = \[0\] \[0\]/g, 1],
  ['YSF', 'ysf', '-fy', /V\/D2 RID Mode Repeater CC/g, 1],
  ['dPMR', 'dpmr', '-fm -xd -Z', /CCH OK\/OK/g, 50],
  ['M17', 'm17', '-fz', /SRC: N0CALL/g, 1],
  ['EDACS', 'edacs', '-fh', /Site ID \[02\]\[002\]/g, 1],
  ['ProVoice (IMBE)', 'provoice', '-fp -Z', /IMBE [0-9A-F]+ err = \[0\] \[0\]  7100/g, 1],
  ['TETRA real-air sync', 'tetra_call_real_air_72k', '-fT', /\[TETRA BSCH\] MCC=228 MNC=8889 CC=0x01/g, 200],
  ['TETRA real-air speech', 'tetra_call_real_air_72k', '-fT -Z', /\[TETRA TCH\/FS\] CC=1  dec_bits=274  crc=ok/g, 40],
  ['Auto mode, M17', 'm17', '-fa', /SRC: N0CALL/g, 1],
];

for (const [name, fixture, mode, expected, minMatches] of cases) {
  test(name, () => {
    const { log } = replay(fixture, fixture, [...mode.split(' '), '-o', 'null']);
    const matches = log.match(expected)?.length ?? 0;
    assert.ok(matches >= minMatches, `Matched ${expected} ${matches} times; expected at least ${minMatches}`);
  });
}

test('P25 Phase 1 control fixture logs its system identity', () => {
  const { log } = replay('p25p1-identity', 'p25p1_c4fm_cc', ['-f1', '-o', 'null']);
  assert.match(log, /WACN: BEE00; SYS: 14C; NAC\/CC: 140; RFSS: 005; Site: 009;/);
});

test('DMR Tier III control fixture logs its control data', () => {
  const { log } = replay('dmr-t3-identity', 'dmr_t3_cc', ['-fs', '-o', 'null']);
  assert.match(log, /Color Code=01 \| CSBK/);
  assert.match(log, /Connect Plus Control Channel - Net ID: 171 Site ID: 6/);
});

test('M17 Codec2 produces nonzero PCM', () => {
  const { log, stdout } = replay('m17-codec2', 'm17', ['-fz', '-Z', '-o', '-']);
  assert.match(log, /SRC: N0CALL/);
  assert.match(log, /CODEC2:/);
  assert.equal(stdout.length % 2, 0);
  assert.ok(stdout.some((byte) => byte !== 0), 'Expected nonempty, nonzero PCM');
});

const cryptoTools = fileURLToPath(new URL('../packages/engine/dist/test/', import.meta.url));
for (const cipher of ['aes_ofb', 'des', 'rc4']) {
  test(`wasm ${cipher} matches upstream known-answer vectors`, () => {
    execFileSync(process.execPath, [join(cryptoTools, `dsd-web-test-${cipher}.cjs`)], { timeout: 10_000 });
  });
}

test('M17 AES reference ciphertext decodes to the clear replay with a session key', () => {
  mkdirSync(results, { recursive: true });
  const cwd = mkdtempSync(join(results, 'm17-aes-'));
  const clear = 'clear.bin';
  const encrypted = 'encrypted.bin';
  execFileSync(process.execPath, [join(cryptoTools, 'dsd-web-m17-fixture.cjs'), clear, encrypted], { cwd, timeout: 10_000 });

  // Public test key from dsd-neo's m17_reference_vectors.h, not a user key.
  const key = ['--m17-aes-key', '000102030405060708090a0b0c0d0e0f'];
  const decode = (label, input, options = [], binary) =>
    runDecoder(label, cwd, ['-fz', '-Z', '-o', '-', '-i', input, ...options], binary);
  const plaintext = decode('clear', clear);
  const locked = decode('locked', encrypted);
  const unlocked = decode('unlocked', encrypted, key);
  const codecFrames = ({ log }) => log.match(/CODEC2: [^\r\n]+/g) ?? [];
  assert.match(locked.log, /\*Encrypted\*/);
  assert.equal(codecFrames(locked).length, 0);
  assert.ok(locked.stdout.every((byte) => byte === 0), 'encrypted audio without a key must be silent');
  assert.ok(plaintext.stdout.some(byte => byte !== 0), 'clear replay must produce nonzero PCM');
  const frames = codecFrames(unlocked);
  assert.equal(frames.length, 24);
  assert.deepEqual(frames, codecFrames(plaintext));
  assert.deepEqual(unlocked.stdout, plaintext.stdout);
  if (process.env.DSDWEB_NATIVE_CLI) {
    const native = decode('native-unlocked', encrypted, key, process.env.DSDWEB_NATIVE_CLI);
    assert.deepEqual(codecFrames(native), frames);
  }
});

test('allow-list mode follows only listed talkgroups', () => {
  mkdirSync(results, { recursive: true });
  const pcm = (label, csv) => {
    const cwd = mkdtempSync(join(results, `${label}-`));
    writeFileSync(join(cwd, 'groups.csv'), csv);
    const { log, stdout } = replay(label, 'p25p1_c4fm_vc', ['-f1', '-o', '-', '-G', join(cwd, 'groups.csv'), '-W']);
    return { log, nonzero: stdout.filter((byte) => byte !== 0).length };
  };
  const header = 'DEC,Mode,Name,Tag\n';
  assert.equal(pcm('allow-excluded', `${header}999,A,Other,X\n`).nonzero, 0);
  assert.ok(pcm('allow-listed', `${header}1,A,One,X\n`).nonzero > 1000);
});