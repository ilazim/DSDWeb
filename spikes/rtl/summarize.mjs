import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const here = new URL('./', import.meta.url);
const native = readFileSync(new URL('native-reference.stderr.log', here), 'utf8');
function decode(text) {
  return {
    tsbk: (text.match(/Sync:\s*\+P25p1[^\n]* TSBK/g) ?? []).length,
    acquisitionDrops: (text.match(/acquisition sync[^\n]*dropped:/gi) ?? []).length,
    crcErrors: (text.match(/[^\n]*(?:CRC[^\n]*(?:error|fail|bad)|(?:error|fail|bad)[^\n]*CRC)[^\n]*/gi) ?? []).length,
    identity: text.match(/WACN: [0-9A-F]+; SYS: [0-9A-F]+; NAC\/CC: [0-9A-F]+; RFSS: \d+; Site: \d+/i)?.[0],
  };
}
console.log('Native', decode(native));
const rows = [];
for (const filename of readdirSync(here).filter(name => /^radio-.*s(?:-[\w-]+)?\.json$/.test(name))) {
  const { browser, source, requestedRate, duration, report, cpu, latency, error } = JSON.parse(readFileSync(new URL(filename, here), 'utf8'));
  const metrics = report?.final ?? report?.result ?? report?.output?.map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).find(line => line?.bytes !== undefined);
  const row = { filename, browser, source, requestedRate, duration, error, exit: report?.exitCode ?? report?.exit,
    cpu: cpu?.percentOfOneLogicalCpu, metrics, latency,
    retries: report?.tuneFailures?.filter(failure => failure.retrying).length,
    failedTunes: report?.tuneFailures?.filter(failure => !failure.retrying).length,
    decode: report?.decoded ? decode(report.decoded.join('\n')) : undefined };
  rows.push(row);
  console.log(filename, JSON.stringify(row));
}

if (process.argv.includes('--update-results')) {
  const path = new URL('RESULTS.md', here);
  const marker = '<!-- measured-runs -->';
  const intro = readFileSync(path, 'utf8').split(marker)[0].trimEnd();
  const table = [
    '| Browser / input | Rate (MS/s) | Run result | USB bytes / nominal | USB discontinuities (mod-256 byte deficit) | Engine bytes / discontinuities | Transport overflow bytes | CPU (% of one logical CPU) |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  const count = value => value === undefined ? '—' : value.toLocaleString('en-US');
  for (const row of rows.filter(row => [60, 120].includes(row.duration) || row.source === 'retunes')) {
    const m = row.metrics ?? {};
    const valid = !['live', 'retunes', 'hopping'].includes(row.source);
    const status = row.error ? 'Failed (see JSON)' : row.exit === 0 || (row.source === 'raw' && row.metrics)
      ? 'Completed' : `Exit ${row.exit ?? 'unknown'}`;
    const label = row.source === 'retunes' ? row.source : `${row.source} ${row.duration}s`;
    table.push(`| ${row.browser} / ${label} | ${((m.rate ?? row.requestedRate) / 1e6).toFixed(3)} | [${status}](${row.filename}) | ${count(m.bytesReceived ?? m.bytes)} / ${count(m.expectedNominalBytes)} | ${valid ? `${count(m.counterDiscontinuities)} (${count(m.counterMissingModulo)})` : 'RF I/Q'} | ${count(m.bytesDequeued)} / ${valid ? count(m.engineDiscontinuities) : 'RF I/Q'} | ${count(m.overflowBytes)} | ${row.cpu?.toFixed(1) ?? '—'} |`);
  }
  const lines = rows.filter(row => row.source === 'live' && [60, 120].includes(row.duration)).map(row => {
    const d = row.decode ?? {};
    return `- **${row.browser} live ${row.duration}s:** ${d.identity ?? 'Control-channel identity unavailable'}; ${d.tsbk ?? 0} TSBK sync lines, ${d.acquisitionDrops ?? 0} dropped acquisition syncs, ${d.crcErrors ?? 0} matching CRC-error lines. ${row.metrics?.actualHz ? `Capture frequency ${row.metrics.actualHz} Hz; gain ${row.metrics.gain} dB; correction ${row.metrics.ppm} ppm.` : ''}`;
  });
  for (const row of rows.filter(row => row.latency?.count)) {
    lines.push(`- **${row.browser} retune:** ${row.latency.count} retunes; median ${row.latency.medianMs.toFixed(2)} ms, worst ${row.latency.worstMs.toFixed(2)} ms from tune API call to enqueue of the first new block.`);
  }
  writeFileSync(path, `${intro}\n\n${marker}\n\n## Saved measurement results\n\n${table.join('\n')}\n\n${lines.join('\n')}\n`);
}
