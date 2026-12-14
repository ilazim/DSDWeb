// Phase 0.1: compares the WebAssembly build against dsd-neo's official Windows release of the same
// version on the same recordings: the decoded voice (16-bit PCM written to stdout with -o -) and
// the decoder's text output with timestamps and file paths removed.
//   node spikes/engine/compare-native.mjs <dsd-neo.exe> [dsd-neo.js]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const nativeBin = resolve(process.argv[2]);
const wasmBin = resolve(process.argv[3] ?? join(root, 'build/wasm/dsdneo/apps/dsd-cli/dsd-neo.js'));
const fixtures = join(root, 'third_party/dsd-neo/tests/fixtures/iq');
const out = join(root, 'spikes/engine/results/compare');
mkdirSync(out, { recursive: true });

const cases = [
  ['p25p1_c4fm_vc', '-f1'],
  ['p25p1_cqpsk_vc', '-f1 -mq'],
  ['dmr_voice_synth', '-fs'],
  ['nxdn48', '-fi'],
  ['dstar', '-fd'],
  ['ysf', '-fy'],
  ['provoice', '-fp'],
  ['tetra_call_real_air_72k', '-fT'],
  ['p25p2_cc', '-f2'],
];

const clean = (s) =>
  s
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r/g, '')
    .replace(/\d{2}:\d{2}:\d{2}/g, 'HH:MM:SS')
    .replace(/\d{4}-\d{2}-\d{2}/g, 'YYYY-MM-DD')
    .replace(/[A-Za-z]:[\\/][^\s'"]*|\/[^\s'"]*\.iq(\.json)?/g, '<path>')
    .split('\n')
    .filter((l) => !/build|version|Version|git|Build|PortAudio|audio output|Audio|NOTICE: Exiting/.test(l))
    .join('\n');

function run(bin, isWasm, fixture, mode) {
  const args = [...(isWasm ? [bin] : []), '--frontend', 'none', ...mode.split(' '), '-o', '-', '--iq-replay', join(fixtures, `${fixture}.iq.json`)];
  const r = spawnSync(isWasm ? process.execPath : bin, args, { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, timeout: 300_000 });
  return { status: r.status, pcm: r.stdout ?? Buffer.alloc(0), log: clean((r.stderr ?? Buffer.alloc(0)).toString('utf8')) };
}

function pcmStats(a, b) {
  const n = Math.min(a.length, b.length) >> 1;
  let maxDiff = 0;
  let sumSq = 0;
  let sigSq = 0;
  for (let i = 0; i < n; i++) {
    const x = a.readInt16LE(i * 2);
    const y = b.readInt16LE(i * 2);
    const d = Math.abs(x - y);
    if (d > maxDiff) maxDiff = d;
    sumSq += d * d;
    sigSq += x * x;
  }
  const snr = sumSq === 0 ? Infinity : 10 * Math.log10(sigSq / sumSq);
  return { samples: n, maxDiff, snrDb: snr };
}

const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 12);
const rows = [];
for (const [fixture, mode] of cases) {
  const n = run(nativeBin, false, fixture, mode);
  const w = run(wasmBin, true, fixture, mode);
  writeFileSync(join(out, `${fixture}.native.log`), n.log);
  writeFileSync(join(out, `${fixture}.wasm.log`), w.log);
  const nl = n.log.split('\n');
  const wl = w.log.split('\n');
  let sameLines = 0;
  for (let i = 0; i < Math.min(nl.length, wl.length); i++) if (nl[i] === wl[i]) sameLines++;
  const st = pcmStats(n.pcm, w.pcm);
  const row = {
    fixture, mode,
    exit: `${n.status}/${w.status}`,
    pcmBytes: `${n.pcm.length}/${w.pcm.length}`,
    pcmIdentical: n.pcm.equals(w.pcm),
    pcmHash: `${sha(n.pcm)}/${sha(w.pcm)}`,
    pcmMaxDiff: st.maxDiff,
    pcmSnrDb: st.snrDb,
    logLines: `${nl.length}/${wl.length}`,
    logIdentical: n.log === w.log,
    logSameLinePct: Math.round((100 * sameLines) / Math.max(nl.length, wl.length)),
  };
  rows.push(row);
  console.log(
    `${fixture.padEnd(26)} exit ${row.exit}  pcm ${row.pcmIdentical ? 'IDENTICAL' : `differs (max ${st.maxDiff}, SNR ${st.snrDb.toFixed(1)} dB)`}  bytes ${row.pcmBytes}  log ${row.logIdentical ? 'IDENTICAL' : `${row.logSameLinePct}% same lines (${row.logLines})`}`,
  );
}
writeFileSync(join(out, 'summary.json'), JSON.stringify(rows, null, 2));
