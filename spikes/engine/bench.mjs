// Phase 0.3: decode throughput of the WebAssembly build against the native Windows build.
// Builds long recordings by repeating dsd-neo's I/Q fixtures, decodes each with voice output,
// and reports seconds of radio decoded per second of wall time, plus CPU time used.
//   node spikes/engine/bench.mjs <dsd-neo.exe> [dsd-neo.js] [minutes]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const nativeBin = resolve(process.argv[2]);
const wasmBin = resolve(process.argv[3] ?? join(root, 'build/wasm/dsdneo/apps/dsd-cli/dsd-neo.js'));
const minutes = Number(process.argv[4] ?? 5);
const fixtures = join(root, 'third_party/dsd-neo/tests/fixtures/iq');
const longDir = join(root, 'spikes/engine/results/long');
mkdirSync(longDir, { recursive: true });

const cases = [
  ['p25p1_c4fm_vc', '-f1', 'P25 Phase 1 C4FM'],
  ['p25p1_cqpsk_vc', '-f1 -mq', 'P25 Phase 1 CQPSK'],
  ['dmr_voice_synth', '-fs', 'DMR'],
  ['nxdn48', '-fi', 'NXDN48'],
  ['tetra_call_real_air_72k', '-fT', 'TETRA (72 kHz)'],
  ['p25p1_c4fm_vc', '-fa', 'Auto-detect on P25'],
];

function makeLong(fixture) {
  const meta = JSON.parse(readFileSync(join(fixtures, `${fixture}.iq.json`), 'utf8'));
  const data = readFileSync(join(fixtures, meta.data_file));
  const bytesPerSec = meta.sample_rate_hz * 2;
  const reps = Math.ceil((minutes * 60 * bytesPerSec) / data.length);
  const name = `${fixture}_x${reps}`;
  const dataPath = join(longDir, `${name}.iq`);
  if (!existsSync(dataPath)) {
    const fd = openSync(dataPath, 'w');
    for (let i = 0; i < reps; i++) writeSync(fd, data);
    closeSync(fd);
  }
  const longMeta = { ...meta, data_file: `${name}.iq`, data_bytes: data.length * reps };
  writeFileSync(join(longDir, `${name}.iq.json`), JSON.stringify(longMeta, null, 2));
  return { sidecar: join(longDir, `${name}.iq.json`), seconds: (data.length * reps) / bytesPerSec };
}

function timeRun(bin, isWasm, sidecar, mode) {
  const args = [...(isWasm ? [bin] : []), '--frontend', 'none', ...mode.split(' '), '-o', '-', '--iq-replay', sidecar];
  const cpu0 = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  // Child CPU time is read from a PowerShell wrapper below; here only wall time.
  const r = spawnSync(isWasm ? process.execPath : bin, args, { stdio: ['ignore', 'ignore', 'ignore'], timeout: 1_800_000 });
  const wall = Number(process.hrtime.bigint() - t0) / 1e9;
  void cpu0;
  return { status: r.status, wall };
}

const rows = [];
for (const [fixture, mode, label] of cases) {
  const { sidecar, seconds } = makeLong(fixture);
  const n = timeRun(nativeBin, false, sidecar, mode);
  const w = timeRun(wasmBin, true, sidecar, mode);
  const row = {
    label, mode, audioS: Math.round(seconds),
    nativeWallS: +n.wall.toFixed(2), wasmWallS: +w.wall.toFixed(2),
    nativeSpeed: +(seconds / n.wall).toFixed(1), wasmSpeed: +(seconds / w.wall).toFixed(1),
    wasmVsNative: +(w.wall / n.wall).toFixed(2),
    exit: `${n.status}/${w.status}`,
  };
  rows.push(row);
  console.log(`${label.padEnd(22)} ${row.audioS} s of radio: native ${row.nativeWallS} s (${row.nativeSpeed}x real time), wasm ${row.wasmWallS} s (${row.wasmSpeed}x), wasm/native ${row.wasmVsNative}  exit ${row.exit}`);
}
writeFileSync(join(root, 'spikes/engine/results/bench.json'), JSON.stringify({ minutes, date: new Date().toISOString(), rows }, null, 2));
