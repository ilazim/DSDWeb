import { existsSync, readFileSync, statSync } from 'node:fs';
import { decodeSummary } from './cases.mjs';

const modes = ['p25', 'dmr', 'tetra'];
const runtimes = ['native', 'node', 'chrome', 'edge'];
const rates = [1024000, 2048000, 2400000];
function row(tag, runtime, pacing, mode, rate, cap = 0, seconds = 120) {
  const path = `spikes/perf/runs/${tag}-${runtime}-${pacing}-${mode}-${rate}-${seconds}s-cap${cap}`;
  if (!existsSync(`${path}.json`)) return null;
  const data = JSON.parse(readFileSync(`${path}.json`, 'utf8'));
  // The first browser throughput run overwrote the scalar sample count with
  // snapshots. The original decode log is the authority for the EOF check.
  if (Array.isArray(data.samples)) {
    data.cpuSamples = data.samples;
    Object.assign(data, decodeSummary(mode, readFileSync(`${path}.log`, 'utf8')));
    data.pass = data.exitCode === 0 && data.matches > 0 && data.samples === rate * seconds;
  }
  return data;
}

function cell(r) {
  if (!r) return '—';
  if (!r.pass) return 'FAIL';
  return `${r.speed.toFixed(2)} / ${r.cpuPerRadioS.toFixed(3)} / ${r.matches}`;
}
console.log('| MS/s | Mode | Native | Node | Chrome | Edge |');
console.log('|---:|---|---:|---:|---:|---:|');
for (const rate of rates) for (const mode of modes) {
  console.log(`| ${rate / 1e6} | ${mode} | ${runtimes.map((runtime) =>
    cell(row('baseline', runtime, 'fast', mode, rate))).join(' | ')} |`);
}

console.log('\n| MS/s | Runtime | Cap (%) | Wall (s) | Avg core % | Peak core % | Avg machine % | Peak machine % | Matches | Drop/overrun lines |');
console.log('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const rate of rates) for (const runtime of ['chrome', 'edge']) for (const cap of [0, 3, 1, 0.75, 0.5]) {
  const r = row(cap ? 'caps' : 'paced', runtime, 'realtime', 'tetra', rate, cap);
  if (!r) continue;
  if (r.error) { console.log(`| ${rate / 1e6} | ${runtime} | ${cap} | ${r.error.replaceAll('|', '/')} | | | | | | |`); continue; }
  console.log(`| ${rate / 1e6} | ${runtime} | ${cap || 'off'} | ${r.wallS.toFixed(2)} | ${r.avgCorePct.toFixed(2)} | ${r.peakCorePct.toFixed(2)} | ${(r.avgCorePct / 16).toFixed(2)} | ${(r.peakCorePct / 16).toFixed(2)} | ${r.matches} | ${r.warnings.length} |`);
}

console.log('\n| Variant | Bytes | × real time / CPU s per radio s / matches | Wasm heap MiB begin/end | Worker objects / used | Peak sampled job working set (MiB) |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const variant of ['baseline', 'fixed', 'growable', 'small', 'o2', 'lto', 'no-simd']) {
  const path = `build/wasm/perf-web-${variant}/dsd-neo.wasm`;
  if (!existsSync(path)) { console.log(`| ${variant} | — | — | — | — | — |`); continue; }
  const r = row(`option-${variant}`, 'chrome', 'fast', 'tetra', 2400000)
    ?? (variant === 'baseline' ? null : row(variant, 'chrome', 'fast', 'tetra', 2400000));
  const mib = (v) => Number.isFinite(v) ? (v / 1048576).toFixed(0) : '—';
  const maxSet = r?.cpuSamples && Math.max(...r.cpuSamples.map((s) => s.workingSet));
  console.log(`| ${variant} | ${statSync(path).size} | ${cell(r)} | ${mib(r?.initialHeapBytes)} / ${mib(r?.finalHeapBytes)} | ${r?.workerCount ?? '—'} / ${r?.startedWorkers || '—'} | ${mib(maxSet)} |`);
}
