// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInbandFixture, inband } from './inband-fixture.mjs';
import { replay, results, runDecoder } from './node-engine.mjs';
import { cu8ToComplex, feedVoice, iqFixture, loadReplay, startDecoder } from './multi-decoder.mjs';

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

test('parse-only P25 control replay publishes typed grants at the mapped frequency', { timeout: 20_000 }, async () => {
  const session = await startDecoder('@dsdweb/engine/browser', {}, ['grant']);
  session.engine.FS.writeFile('/bandplan.csv', inband.bandPlan);
  session.run(['-f1', '-mq', '--p25-bandplan', '/bandplan.csv', ...loadReplay(session.engine, 'p25p1_cqpsk_cc')]);
  assert.equal(await session.exited, 0, session.logs.join('\n'));
  const grants = session.messages.filter(row => row.type === 'grant').map(row => row.grant);
  assert.ok(grants.some(grant => grant.protocol === 'p25p1' && grant.kind === 'group' && grant.slot === null
    && grant.update && grant.tg === 20182 && grant.freqHz === inband.voiceHz), JSON.stringify(grants));
  assert.equal(new Set(grants.map(grant => grant.id)).size, grants.length);
});

function dmrFixture(file, args) {
  mkdirSync(results, { recursive: true });
  const cwd = mkdtempSync(join(results, 'multi-decoder-dmr-'));
  execFileSync(process.execPath, [join(cryptoTools, 'dsd-web-dmr-fixture.cjs'), ...args], { cwd, timeout: 10_000 });
  return readFileSync(join(cwd, file));
}

test('parse-only DMR control replay publishes Tier III and Connect Plus grants', { timeout: 20_000 }, async () => {
  const wav = dmrFixture('control.wav', ['control']);
  const session = await startDecoder('@dsdweb/engine/browser', {}, ['grant']);
  session.engine.FS.writeFile('/channels.csv', 'channel,frequency_hz\n3,454600000\n5,454625000\n');
  session.engine.FS.writeFile('/control.wav', wav);
  session.run(['-fs', '-C', '/channels.csv', '-i', '/control.wav']);
  assert.equal(await session.exited, 0, session.logs.join('\n'));
  const grants = session.messages.filter(row => row.type === 'grant').map(row => row.grant);
  for (const [slot, tg, src, freqHz] of [[1, 100, 1001, 454600000], [0, 300, 2001, 454625000]]) {
    assert.ok(grants.some(grant => grant.protocol === 'dmr' && grant.kind === 'group'
      && grant.slot === slot && grant.tg === tg && grant.src === src && grant.freqHz === freqHz), session.logs.join('\n'));
  }
});

const voiceCaptureStart = 6 * 2 ** 32; // Exercise both words of the ring's capture position.

async function voiceReplay(args, samples, setup) {
  const events = [];
  const session = await startDecoder('@dsdweb/engine/browser/voice', {
    voiceOutput(slot, id, generation, tg, src, enc, reason, samplePos, pcm, decryptable, algid, kid) {
      events.push({ slot, id, generation, tg, src, enc, reason, samplePos, pcm: pcm?.slice(), decryptable, algid, kid });
    },
  });
  setup?.(session.engine);
  const ring = session.openVoice();
  ring.request(7);
  session.run([...args, '-i', 'web-complex']);
  try {
    await feedVoice(ring, samples, 7, voiceCaptureStart);
  } catch (error) {
    throw new Error(`${error.message}\n${session.logs.join('\n')}`, { cause: error });
  } finally {
    session.close();
  }
  assert.equal(await session.exited, 0, session.logs.join('\n'));
  return { events, log: session.logs.join('\n') };
}

for (const [modulation, flag, tg, src] of [['c4fm', '-mc', 1, 1], ['cqpsk', '-mq', 10384, 41183]]) {
  test(`live CF32 P25 ${modulation} voice yields tagged mono PCM and an ordered end`, { timeout: 25_000 }, async () => {
    const { events, log } = await voiceReplay(['-f1', flag], cu8ToComplex(iqFixture(`p25p1_${modulation}_vc`)));
    const first = events.find(event => event.pcm?.some(sample => sample !== 0));
    assert.ok(first, log);
    assert.equal(first.slot, -1);
    assert.equal(first.tg, tg);
    assert.equal(first.src, src);
    assert.equal(first.enc, 0);
    assert.equal(first.generation, 7);
    assert.ok(first.id > 0);
    assert.equal(first.pcm.length, 160);
    assert.ok(first.samplePos >= voiceCaptureStart / 6 && first.samplePos < voiceCaptureStart / 6 + 24_000);
    assert.ok(events.slice(events.indexOf(first) + 1).some(event => event.id === first.id && event.reason > 0));
  });
}

test('live CF32 DMR keeps distinct tagged PCM in both slots', { timeout: 25_000 }, async () => {
  const wav = dmrFixture('dual.wav', ['-t', '3', '-o', 'dual.wav', '--s1', 'voice', '--s2', 'voice', '--pulse', 'rc']);
  const data = wav.indexOf('data', 12) + 8; // generator writes mono PCM16 with a standard RIFF data chunk
  assert.equal(wav.readUInt32LE(24), 48_000);
  const samples = new Float32Array(wav.readUInt32LE(data - 4));
  let phase = 0;
  for (let offset = 0; offset < samples.length; offset += 2) {
    phase += 2 * Math.PI * 1944 / 48_000 * wav.readInt16LE(data + offset) / 9000;
    samples[offset] = 0.8 * Math.cos(phase);
    samples[offset + 1] = 0.8 * Math.sin(phase);
  }
  const { events, log } = await voiceReplay(['-fs'], samples);
  const frames = [0, 1].map(slot => events.find(event => event.slot === slot && event.pcm?.some(sample => sample !== 0)));
  assert.ok(frames[0] && frames[1], log);
  // The native call epoch is per slot; the worker includes the slot in the public callId.
  assert.notEqual(`${frames[0].slot}:${frames[0].id}`, `${frames[1].slot}:${frames[1].id}`);
  assert.deepEqual(frames.map(frame => frame.tg), [100, 101]);
  assert.deepEqual(frames.map(frame => frame.src), [1001, 1002]);
  for (const frame of frames) assert.ok(frame.samplePos >= voiceCaptureStart / 6);
});
// A DMR call on slot 1, AES-256 encrypted with a key made for this run (never written to the repository or the log).
const words = (hex) => hex.match(/.{16}/g);
const aesCall = (key, kid, tg = 100) => {
  const wav = dmrFixture('aes.wav', ['-t', '3', '-o', 'aes.wav', '--alg', 'aes256', '--key', key, '--kid', String(kid), '--tg', String(tg), '--pulse', 'rc']);
  const data = wav.indexOf('data', 12) + 8;
  const samples = new Float32Array(wav.readUInt32LE(data - 4));
  let phase = 0;
  for (let offset = 0; offset < samples.length; offset += 2) {
    phase += 2 * Math.PI * 1944 / 48_000 * wav.readInt16LE(data + offset) / 9000;
    samples[offset] = 0.8 * Math.cos(phase);
    samples[offset + 1] = 0.8 * Math.sin(phase);
  }
  return samples;
};
const keyring = (rows) => (engine) => {
  engine.FS.writeFile('/keys.csv', ['key id (hex),value0,value1,value2,value3', ...rows.map(([id, hex]) => `${id.toString(16)},${words(hex).join(',')}`)].join('\n'));
};
const encrypted = (events) => events.filter(event => event.slot === 0 && event.enc === 1);
const keyApplied = (events) => encrypted(events).map(event => event.decryptable);
const randomKey = () => randomBytes(32).toString('hex');

test('the decoder reports whether a key is applied to an encrypted call: plain key, no key, short key, wrong key', { timeout: 120_000 }, async () => {
  const key = randomKey();
  const samples = aesCall(key, 7);
  const run = (args, setup) => voiceReplay(['-fs', ...args], samples, setup);

  const keyed = await run(['-H', words(key).join(' ')]);
  assert.ok(encrypted(keyed.events).length > 0, keyed.log);
  assert.ok(encrypted(keyed.events).every(event => event.algid === 0x25 && event.kid === 7), 'the call carries its algorithm and key id');
  assert.ok(keyApplied(keyed.events).every(Boolean), 'a plain key wide enough for AES-256 is applied');

  const none = await run([]);
  assert.ok(keyApplied(none.events).every(applied => applied === 0), 'no key: not applied');

  const short = await run(['-H', words(key).slice(0, 2).join(' ')]);
  assert.ok(keyApplied(short.events).every(applied => applied === 0), 'a key too short for AES-256: not applied');

  // The decoder cannot know a key is wrong: it reports it applied and the audio it makes is noise, not the call.
  const wrong = await run(['-H', words(randomKey()).join(' ')]);
  assert.ok(keyApplied(wrong.events).every(Boolean), 'a wrong key still counts as applied');
  const pcm = (events) => encrypted(events).filter(event => event.pcm).map(event => Array.from(event.pcm).join(','));
  assert.notDeepEqual(pcm(wrong.events), pcm(keyed.events), 'a wrong key does not give the same audio as the right one');
});

test('a keyring is applied only when it holds the call key id, and a talkgroup map picks the entry by talkgroup', { timeout: 120_000 }, async () => {
  const key = randomKey();
  const samples = aesCall(key, 7);
  const run = (args, rows, tgMap) => voiceReplay(['-fs', ...args], samples, (engine) => {
    keyring(rows)(engine);
    if (tgMap) engine.FS.writeFile('/tg.csv', tgMap);
  });
  // The keyring entry is activated by the first voice frames, so the frames before that are reported unkeyed (and are ciphertext noise).
  const settled = (events) => keyApplied(events).slice(-20);
  const hit = await run(['-K', '/keys.csv'], [[7, key]]);
  assert.ok(settled(hit.events).length === 20 && settled(hit.events).every(Boolean), 'the keyring entry for the call key id is applied');
  const miss = await run(['-K', '/keys.csv'], [[9, key]]);
  assert.ok(keyApplied(miss.events).every(applied => applied === 0), 'a keyring without the call key id applies nothing');

  // The map sends talkgroup 100 to entry 0x21 whatever key id the call signals.
  const mapped = await run(['-K', '/keys.csv', '--dmr-tg-key-csv', '/tg.csv'], [[0x21, key]], 'tg,keyid\n100,21\n');
  assert.ok(settled(mapped.events).length === 20 && settled(mapped.events).every(Boolean), 'a talkgroup map hit selects the entry');
  const other = await run(['-K', '/keys.csv', '--dmr-tg-key-csv', '/tg.csv'], [[0x21, key]], 'tg,keyid\n200,21\n');
  assert.ok(keyApplied(other.events).every(applied => applied === 0), 'a talkgroup map miss falls back to the signaled key id, which the keyring lacks');
});

// Documents a decoder defect (reported, not worked around): with a keyring selected, mbe_activate_keyloader_slot() replaces the
// slot's plain key with the keyring entry for the call's key id, or with nothing when there is none. The flag follows what the
// decoder does, so it is truthful about the audio, but the plain key the user loaded is lost. If upstream fixes this, update it.
test('a plain key and a keyring together: the keyring replaces the plain key (known decoder defect)', { timeout: 120_000 }, async () => {
  const key = randomKey();
  const other = randomKey();
  const samples = aesCall(key, 7);
  const run = (args, rows) => voiceReplay(['-fs', ...args], samples, keyring(rows));
  const audio = (events) => encrypted(events).filter(event => event.pcm).slice(-20).map(event => Array.from(event.pcm).join(',')).join('|');
  const plain = await voiceReplay(['-fs', '-H', words(key).join(' ')], samples);
  const lacking = await run(['-H', words(key).join(' '), '-K', '/keys.csv'], [[9, other]]);
  assert.equal(encrypted(lacking.events).filter(event => event.pcm).length, 0, 'the right plain key is dropped and the call is muted');
  const replaced = await run(['-H', words(key).join(' '), '-K', '/keys.csv'], [[7, other]]);
  assert.ok(keyApplied(replaced.events).slice(-20).every(Boolean), 'the keyring entry counts as a key');
  assert.notEqual(audio(replaced.events), audio(plain.events), 'but the audio is not what the plain key gives');
  const right = await run(['-K', '/keys.csv'], [[7, key]]);
  assert.equal(audio(right.events), audio(plain.events), 'a keyring entry with the right key gives the same audio as the plain key');
});

test('a clear call is never reported as keyed', { timeout: 60_000 }, async () => {
  const wav = dmrFixture('clear.wav', ['-t', '3', '-o', 'clear.wav', '--pulse', 'rc']);
  const data = wav.indexOf('data', 12) + 8;
  const samples = new Float32Array(wav.readUInt32LE(data - 4));
  let phase = 0;
  for (let offset = 0; offset < samples.length; offset += 2) {
    phase += 2 * Math.PI * 1944 / 48_000 * wav.readInt16LE(data + offset) / 9000;
    samples[offset] = 0.8 * Math.cos(phase);
    samples[offset + 1] = 0.8 * Math.sin(phase);
  }
  const { events } = await voiceReplay(['-fs'], samples);
  assert.ok(events.some(event => event.pcm?.some(sample => sample !== 0)));
  assert.ok(events.every(event => event.enc !== 1 && !event.decryptable));
});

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

test('--rtl-inband follows a grant inside the capture span with zero hardware retunes', () => {
  mkdirSync(results, { recursive: true });
  const cwd = mkdtempSync(join(results, 'inband-'));
  const { sidecar, bandPlan } = buildInbandFixture(cwd);
  const decode = (label, extra) => runDecoder(label, cwd, ['-f1', '-mq', '-T', '-o', 'null', '--p25-bandplan', bandPlan,
    '--iq-replay', sidecar, ...extra]).log;
  const voice = (log) => log.match(/Group Voice Channel User - Group 10384 Source 41183/g)?.length ?? 0;

  // The capture is centred between the control channel (-125 kHz) and the voice channel (+125 kHz): without the mixer
  // the decoder hears neither.
  assert.equal(voice(decode('plain', [])), 0);

  const log = decode('inband', ['--rtl-inband', '--rtl-span-center', String(inband.spanCenterHz)]);
  assert.equal(log.match(/In-band follow: 390700000 Hz at \+125000 Hz from the capture centre 390575000 Hz/g)?.length, 1);
  assert.match(log, /\[P25 SM\] ON_CC -> TUNED \(grant\)/);
  assert.ok(voice(log) >= 5, `voice decoded ${voice(log)} times`);
  assert.match(log, /LDU1/);
  assert.doesNotMatch(log, /Retune applied|Retune failed|Retune ignored|grant-tune-(deferred|failed)/);
});

test('--rtl-inband leaves a channel outside the span to the hardware retune path', () => {
  mkdirSync(results, { recursive: true });
  const cwd = mkdtempSync(join(results, 'inband-outside-'));
  const { sidecar } = buildInbandFixture(cwd);
  // A band plan that puts the granted channel 2 MHz away, past the 80% span of the 384 kS/s capture.
  writeFileSync(join(cwd, 'far.csv'), 'iden,base_hz,spacing_hz,type\n0,390562500,12500,1\n');
  const { log } = runDecoder('outside', cwd, ['-f1', '-mq', '-T', '-o', 'null', '--p25-bandplan', join(cwd, 'far.csv'),
    '--iq-replay', sidecar, '--rtl-inband', '--rtl-span-center', String(inband.spanCenterHz)]);
  assert.doesNotMatch(log, /In-band follow:/);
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
