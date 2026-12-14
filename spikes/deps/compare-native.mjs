// Phase 0.1: compares the WebAssembly build against dsd-neo's official Windows release of the same
// version on the same recordings: the decoded voice (16-bit PCM written to stdout with -o -) and
// the decoder's text output with timestamps and file paths removed.
//   node spikes/deps/compare-native.mjs <dsd-neo.exe> [dsd-neo.js] [browser.json]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases, resultStats } from './cases.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const nativeBin = resolve(process.argv[2]);
const wasmBin = resolve(process.argv[3] ?? join(root, 'build/wasm/deps-dsdneo/apps/dsd-cli/dsd-neo.js'));
const fixtures = join(root, 'third_party/dsd-neo/tests/fixtures/iq');
const out = join(root, 'spikes/deps/results/compare');
mkdirSync(out, { recursive: true });

const clean = (s) =>
  s
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r/g, '')
    .replace(/\d{2}:\d{2}:\d{2}/g, 'HH:MM:SS')
    .replace(/\d{4}-\d{2}-\d{2}/g, 'YYYY-MM-DD')
    .replace(/[A-Za-z]:[\\/][^\s'"]*|\/work\/[^\s'"]+/g, '<path>')
    .split('\n')
    .filter((l) => !/build|version|Version|git|Build|PortAudio|audio output|Audio|NOTICE: Exiting/.test(l))
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .join('\n');

function run(bin, isWasm, test) {
  const { fixture, mode, wav } = test;
  const input = wav ? ['-i', join(out, '..', 'wav', `${fixture}.wav`)]
    : ['--iq-replay', join(fixtures, `${fixture}.iq.json`)];
  const args = [...(isWasm ? [bin] : []), '--frontend', 'none', ...mode.split(' '), '-o', '-', ...input];
  const r = spawnSync(isWasm ? process.execPath : bin, args, { cwd: out, maxBuffer: 512 * 1024 * 1024, timeout: 300_000 });
  if (r.error) throw r.error;
  return { status: r.status, pcm: r.stdout, log: r.stderr.toString('utf8') };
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
  const snr = n === 0 ? 'n/a' : sumSq === 0 ? 'Infinity' : 10 * Math.log10(sigSq / sumSq);
  return { samples: n, maxDiff, snrDb: snr };
}

const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 12);
const rows = [];
const browserFile = process.argv[4];
const browsers = browserFile ? JSON.parse(readFileSync(browserFile, 'utf8')) : {};
for (const test of cases) {
  const { fixture, mode } = test;
  const n = run(nativeBin, false, test);
  const w = run(wasmBin, true, test);
  writeFileSync(join(out, `${fixture}.native.log`), n.log);
  writeFileSync(join(out, `${fixture}.wasm.log`), w.log);
  writeFileSync(join(out, `${fixture}.native.pcm`), n.pcm);
  writeFileSync(join(out, `${fixture}.wasm.pcm`), w.pcm);
  const nativeText = clean(n.log);
  const wasmText = clean(w.log);
  const nl = nativeText.split('\n');
  const wl = wasmText.split('\n');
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
    logIdentical: nativeText === wasmText,
    logSameLinePct: Math.round((100 * sameLines) / Math.max(nl.length, wl.length)),
    native: resultStats(test, n.pcm, n.log, n.status),
    node: resultStats(test, w.pcm, w.log, w.status),
    browsers: Object.fromEntries(Object.entries(browsers).map(([name, data]) => {
      const b = data?.results.find((r) => r.voice && r.fixture === fixture);
      const pcm = b ? readFileSync(join(out, `${fixture}.${name}.pcm`)) : Buffer.alloc(0);
      const log = b ? readFileSync(join(out, `${fixture}.${name}.log`), 'utf8') : '';
      const stats = pcmStats(n.pcm, pcm);
      return [name, { pass: b?.pass ?? false, pcmEqualsNode: pcm.equals(w.pcm),
        logEqualsNode: clean(log) === wasmText, pcmEqualsNative: pcm.equals(n.pcm),
        logEqualsNative: clean(log) === nativeText, pcmMaxDiffVsNative: stats.maxDiff,
        pcmSnrDbVsNative: stats.snrDb }];
    })),
  };
  rows.push(row);
  const snr = typeof st.snrDb === 'number' ? `${st.snrDb.toFixed(1)} dB` : st.snrDb;
  const pcm = row.pcmIdentical ? 'IDENTICAL' : `differs (max ${st.maxDiff}, SNR ${snr})`;
  const log = row.logIdentical ? 'IDENTICAL' : `${row.logSameLinePct}% same lines (${row.logLines})`;
  console.log(`${fixture.padEnd(26)} exit ${row.exit}  pcm ${pcm}  bytes ${row.pcmBytes}  log ${log}`);
}
writeFileSync(join(out, 'summary.json'), JSON.stringify(rows, null, 2));
process.exitCode = rows.every((r) => r.native.pass && r.node.pass && Object.values(r.browsers).every((b) => b.pass)) ? 0 : 1;
