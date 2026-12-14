// Phase 0.1: decodes dsd-neo's I/Q test recordings with the WebAssembly build under Node.
// Each case uses the mode and pass/fail regex from dsd-neo's own test suite (tests/CMakeLists.txt),
// and reports how much faster than real time it decoded.
//   node spikes/deps/run-fixtures.mjs [path/to/dsd-neo.js]
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = resolve(process.argv[2] ?? join(root, 'build/wasm/deps-dsdneo/apps/dsd-cli/dsd-neo.js'));
const fixtures = join(root, 'third_party/dsd-neo/tests/fixtures/iq');
const resultsDir = join(root, 'spikes/deps/results/iq');
mkdirSync(resultsDir, { recursive: true });

// [protocol, upstream test, fixture, mode, expected regex, minimum matches]
const cases = [
  ['P25 Phase 1 C4FM voice', 'DECODE_IQ_P25P1_C4FM_VOICE', 'p25p1_c4fm_vc', '-f1', 'Group Voice Channel User', 1],
  ['P25 Phase 1 C4FM voice (IMBE, -Z)', 'DECODE_IQ_P25P1_C4FM_NO_HDU_F1', 'p25p1_c4fm_no_hdu_synth', '-f1 -Z', 'IMBE [0-9A-F]+ err = \\[0\\] \\[0\\]', 108],
  ['P25 Phase 1 C4FM control', 'DECODE_IQ_P25P1_C4FM_CC', 'p25p1_c4fm_cc', '-f1', 'NAC/CC: 140', 1],
  ['P25 Phase 1 CQPSK voice', 'DECODE_IQ_P25P1_CQPSK_VOICE', 'p25p1_cqpsk_vc', '-f1 -mq', 'Group Voice Channel User', 1],
  ['P25 Phase 2 control', 'DECODE_IQ_P25P2_CC_DETERMINISM', 'p25p2_cc', '-f2', 'P25p2 scrambling code recovered: WACN BEE00 SYSID 164 NAC 161', 1],
  ['DMR voice', 'DECODE_IQ_DMR_VOICE', 'dmr_voice_synth', '-fs', 'Color Code=02 \\| VC6', 1],
  ['DMR Tier III control', 'DECODE_IQ_DMR_T3_CC', 'dmr_t3_cc', '-fs', 'Color Code=01 \\| CSBK', 1],
  ['NXDN48', 'DECODE_IQ_NXDN48', 'nxdn48', '-fi', 'Src=901', 1],
  ['NXDN96', 'DECODE_IQ_NXDN96', 'nxdn96', '-fn', 'RAN 00', 1],
  ['D-STAR (AMBE, -Z)', 'DECODE_IQ_DSTAR_AMBE', 'dstar', '-fd -Z', 'AMBE F709018E901180 err = \\[0\\] \\[0\\]', 1],
  ['YSF', 'DECODE_IQ_YSF', 'ysf', '-fy', 'V/D2 RID Mode Repeater CC', 1],
  ['dPMR', 'DECODE_IQ_DPMR_OFF_AIR', 'dpmr', '-fm -xd -Z', 'CCH OK/OK', 50],
  ['M17', 'DECODE_IQ_M17', 'm17', '-fz', 'SRC: N0CALL', 1],
  ['EDACS', 'DECODE_IQ_EDACS', 'edacs', '-fh', 'Site ID \\[02\\]\\[002\\]', 1],
  ['ProVoice (IMBE, -Z)', 'DECODE_IQ_PROVOICE_IMBE', 'provoice', '-fp -Z', 'IMBE [0-9A-F]+ err = \\[0\\] \\[0\\]  7100', 1],
  ['TETRA real-air sync', 'DECODE_IQ_TETRA_REAL_AIR_CALL_BSCH', 'tetra_call_real_air_72k', '-fT', '\\[TETRA BSCH\\] MCC=228 MNC=8889 CC=0x01', 200],
  ['TETRA real-air speech (-Z)', 'DECODE_IQ_TETRA_REAL_AIR_CALL_TCH_FS', 'tetra_call_real_air_72k', '-fT -Z', '\\[TETRA TCH/FS\\] CC=1  dec_bits=274  crc=ok', 40],
  ['Auto mode, M17', 'DECODE_IQ_M17_AUTO', 'm17', '-fa', 'SRC: N0CALL', 1],
];

function captureSeconds(fixture) {
  const meta = JSON.parse(readFileSync(join(fixtures, `${fixture}.iq.json`), 'utf8'));
  const bytesPerSample = meta.sample_format === 'cf32' ? 8 : meta.sample_format === 'cs16' ? 4 : 2;
  const size = statSync(join(fixtures, meta.data_file ?? `${fixture}.iq`)).size;
  return size / bytesPerSample / meta.sample_rate_hz;
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const rows = [];
for (const [protocol, test, fixture, mode, expected, minMatches] of cases) {
  const work = join(resultsDir, 'work', test);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const args = [bin, '--frontend', 'none', ...mode.split(' '), '-o', 'null', '--iq-replay', join(fixtures, `${fixture}.iq.json`)];
  const t0 = process.hrtime.bigint();
  const run = spawnSync(process.execPath, args, { cwd: work, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 300_000 });
  const wallS = Number(process.hrtime.bigint() - t0) / 1e9;
  const text = stripAnsi(`${run.stdout ?? ''}${run.stderr ?? ''}`);
  writeFileSync(join(resultsDir, `${test}.log`), text);
  const matches = (text.match(new RegExp(expected, 'g')) ?? []).length;
  const audioS = captureSeconds(fixture);
  const pass = run.status === 0 && matches >= minMatches;
  rows.push({ protocol, test, mode, pass, exit: run.status, matches, minMatches, audioS, wallS, speed: audioS / wallS });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${protocol.padEnd(36)} matches ${String(matches).padStart(4)}/${minMatches}  ${audioS.toFixed(1)} s in ${wallS.toFixed(2)} s  (${(audioS / wallS).toFixed(1)}x)`);
}

writeFileSync(join(resultsDir, 'summary.json'), JSON.stringify({ bin, node: process.version, date: new Date().toISOString(), rows }, null, 2));
const failed = rows.filter((r) => !r.pass).length;
console.log(`\n${rows.length - failed}/${rows.length} passed`);
process.exit(failed ? 1 : 0);
