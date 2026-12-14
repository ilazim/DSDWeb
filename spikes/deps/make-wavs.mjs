// Use the official Windows release to capture discriminator samples, not decoded speech.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cases } from './cases.mjs';
import { pcmWav } from './pcm-wav.mjs';

const native = resolve(process.argv[2] ?? 'spikes/engine/downloads/dsd-neo-win/bin/dsd-neo.exe');
const iq = resolve('third_party/dsd-neo/tests/fixtures/iq');
const out = resolve('spikes/deps/results/wav');
mkdirSync(out, { recursive: true });
for (const test of cases.filter((test) => test.wav && !test.external)) {
  const path = join(out, `${test.fixture}.wav`);
  const args = ['--frontend', 'none', ...test.mode.split(' '), '-o', 'null', '-6', path,
    '--iq-replay', join(iq, `${test.fixture}.iq.json`)];
  const run = spawnSync(native, args, { cwd: out, encoding: 'utf8', timeout: 120_000 });
  writeFileSync(join(out, `${test.fixture}.capture.log`), run.stderr ?? '');
  if (run.error || run.status !== 0) throw run.error ?? new Error(`${test.fixture}: exit ${run.status}`);
  const wav = readFileSync(path);
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 16) !== 'WAVEfmt '
      || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 48000
      || wav.readUInt16LE(34) !== 16 || wav.length <= 44) {
    throw new Error(`${path}: expected nonempty 48 kHz mono PCM16 WAV`);
  }
  console.log(`${test.fixture}: ${wav.length} bytes, 48 kHz mono PCM16`);
}

// The upstream dmr_voice I/Q fixture contains control traffic. Add a clear off-air
// discriminator recording from dsd-samples with its actual speech bursts intact.
const fixture = 'dmr_1_48000';
const raw = join(out, `${fixture}.raw`);
const url = `https://raw.githubusercontent.com/szechyjs/dsd-samples/33170291d7d5185c73e06c3eb440513791c237b1/dmr/${fixture}.raw`;
const sha256 = '07e0a88c207b68e048a8b8ac9b949c189ea6830fcdbc1a4c632a9a327a83bfcd';
let pcm;
if (existsSync(raw)) {
  pcm = readFileSync(raw);
} else {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  pcm = Buffer.from(await response.arrayBuffer());
}
if (createHash('sha256').update(pcm).digest('hex') !== sha256) throw new Error(`${fixture}: SHA-256 mismatch`);
writeFileSync(raw, pcm);
const wav = pcmWav(pcm);
writeFileSync(join(out, `${fixture}.wav`), wav);
console.log(`${fixture}: ${wav.length} bytes, 48 kHz mono PCM16`);
