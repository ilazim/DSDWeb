import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [browser, source = 'synthetic', duration = '6', bandwidth = '48', rate = '0', strategy = '', hopCount = '20'] = process.argv.slice(2);
const browsers = {
  chrome: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 9323],
  edge: ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 9324],
};
if (!browsers[browser] || !['synthetic', 'counter', 'live', 'retunes', 'hopping', 'raw', 'jspi', 'asyncify'].includes(source) || !(Number(duration) > 0)) {
  throw new Error('Usage: node spikes/rtl/run-radio.mjs chrome|edge synthetic|counter|live|retunes|hopping|raw|jspi|asyncify seconds [dsp-kHz] [rate-hz]');
}
const [exe, port] = browsers[browser];
const isA = ['jspi', 'asyncify'].includes(source);
const isRaw = source === 'raw';
const page = isRaw ? `connect.html?rate=${rate}&seconds=${duration}&manual` : isA ? `a.html?${source}&seconds=${duration}`
  : `radio.html?${source}&bw=${bandwidth}&rate=${rate}${strategy ? `&strategy=${strategy}` : ''}`;
const pageUrl = `http://localhost:8789/spikes/rtl/${page}`;
const profile = resolve('spikes/rtl/profiles', browser);
const proc = spawn(exe, ['--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const exited = new Promise(resolve => proc.once('exit', resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const result = { browser, source, duration: Number(duration), bandwidth: Number(bandwidth), requestedRate: Number(rate) };
let websocket;

async function openPage() {
  for (let i = 0; i < 75; i++) {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = tabs.find(tab => tab.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error('No browser DevTools endpoint; close any browser using this profile');
}

function readProcessCpu() {
  const script = `
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='${browser === 'chrome' ? 'chrome' : 'msedge'}.exe'")
    foreach ($process in $processes) {
      [pscustomobject]@{ id = $process.ProcessId; parent = $process.ParentProcessId;
        seconds = ([double]$process.UserModeTime + [double]$process.KernelModeTime) / 10000000 }
    }
  `;
  const json = execFileSync('powershell', ['-NoProfile', '-Command', `@(& {${script}}) | ConvertTo-Json -Compress`],
    { encoding: 'utf8', windowsHide: true });
  const entries = JSON.parse(json);
  const children = new Set([proc.pid]);
  for (let oldSize = 0; oldSize !== children.size;) {
    oldSize = children.size;
    for (const row of entries) if (children.has(row.parent)) children.add(row.id);
  }
  return Object.fromEntries(entries.filter(row => children.has(row.id)).map(row => [row.id, row.seconds]));
}

try {
  websocket = new WebSocket(await openPage());
  await new Promise((resolve, reject) => {
    websocket.onopen = resolve;
    websocket.onerror = reject;
  });
  const pending = new Map();
  let id = 0;
  websocket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    pending.get(msg.id)?.(msg);
  };
  async function send(method, params = {}) {
    const requestId = ++id;
    const response = new Promise(resolve => pending.set(requestId, resolve));
    websocket.send(JSON.stringify({ id: requestId, method, params }));
    const timer = AbortSignal.timeout(15000);
    try {
      const msg = await Promise.race([response, new Promise((_, reject) => {
        timer.addEventListener('abort', () => reject(new Error(`CDP timeout: ${method}`)), { once: true });
      })]);
      if (msg.error) throw new Error(JSON.stringify(msg.error));
      return msg.result;
    } finally {
      pending.delete(requestId);
    }
  }
  async function evaluate(expression, awaitPromise = false) {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result?.value;
  }
  const reportExpression = isRaw ? 'window.rtlResult' : isA ? 'window.rtlA' : 'window.rtlReport';
  async function until(predicate, label, seconds = 20) {
    for (let i = 0; i < seconds * 4; i++) {
      const report = await evaluate(reportExpression);
      if (report?.error) {
        result.report = report;
        throw new Error(report.error);
      }
      if (predicate(report)) return report;
      await sleep(250);
    }
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(await evaluate(reportExpression))}`);
  }
  await send('Page.navigate', { url: pageUrl });
  await until(report => report, 'page module');
  if (!isRaw && !isA) {
    await evaluate('window.rtlStart()', true);
    await until(report => report?.stats?.bytesDequeued > 0, 'wasm IQ intake', 45);
  }
  if (source === 'retunes' || source === 'synthetic') {
    const tunes = source === 'retunes' ? Number(hopCount) : 1;
    for (let i = 0; i < tunes; i++) {
      const hz = source === 'synthetic' ? 100100000 : i % 2 ? 390450000 : 390500000;
      // IQ intake starts before the 1 s prebuffer is full and the retune controller starts.
      for (let attempt = 0; attempt < 30; attempt++) {
        result.retuneReturn = await evaluate(`window.rtlTune(${hz})`);
        if (result.retuneReturn !== 1) break;
        await sleep(200);
      }
      await until(report => report?.tunes?.length >= i + 2, 'retune');
    }
  }
  const startCpu = readProcessCpu();
  const startAt = performance.now();
  const startStats = !isRaw && !isA ? (await evaluate(reportExpression))?.stats : null;
  if (isRaw || isA) {
    await evaluate(isRaw ? 'window.rtlRawStart()' : 'document.querySelector("#run").click()');
    result.report = await until(report => isRaw ? report?.result : report?.exit !== undefined,
      'USB measurement', Number(duration) + 30);
  } else {
    const deadline = startAt + Number(duration) * 1000;
    const hops = [];
    let nextHopAt = startAt + 10_000;
    while (performance.now() < deadline) {
      await sleep(Math.min(1000, Math.max(0, deadline - performance.now())));
      const progress = await evaluate(reportExpression);
      if (progress?.error) {
        result.report = progress;
        throw new Error(progress.error);
      }
      if (source === 'hopping' && performance.now() >= nextHopAt && nextHopAt < deadline) {
        const hz = hops.length % 2 ? 390450000 : 390500000;
        const hop = { hz, atSeconds: (performance.now() - startAt) / 1000, decodedStartIndex: progress.decoded.length };
        hop.returnCode = await evaluate(`window.rtlTune(${hz})`);
        hops.push(hop);
        result.hops = hops;
        nextHopAt += 10_000;
      }
    }
  }
  const endAt = performance.now();
  const endCpu = readProcessCpu();
  const cpuSeconds = Object.entries(endCpu).reduce((sum, [pid, seconds]) => sum + seconds - (startCpu[pid] ?? 0), 0);
  result.cpu = { startCpu, endCpu, cpuSeconds, wallSeconds: (endAt - startAt) / 1000,
    percentOfOneLogicalCpu: cpuSeconds / ((endAt - startAt) / 1000) * 100 };
  if (!isRaw && !isA) {
    await evaluate('window.rtlStop()');
    result.report = await until(report => report?.closed && report.exitCode !== undefined, 'clean shutdown');
    result.startStats = startStats;
    if (source === 'retunes') {
      const summarize = tunes => {
        const values = tunes.map(tune => tune.uiToEnqueueMs).sort((a, b) => a - b);
        const middle = Math.floor(values.length / 2);
        return values.length ? { count: values.length,
          medianMs: (values[Math.floor((values.length - 1) / 2)] + values[middle]) / 2,
          worstMs: values.at(-1) } : { count: 0 };
      };
      const tunes = result.report.tunes.slice(1);
      result.latency = { ...summarize(tunes), clean: summarize(tunes.filter(tune => tune.attempts === 1)),
        recovered: summarize(tunes.filter(tune => tune.recoveries?.length)) };
    }
    if (source === 'hopping') {
      for (const [i, hop] of result.hops.entries()) {
        const end = result.hops[i + 1]?.decodedStartIndex ?? result.report.decoded.length;
        const tune = result.report.tunes[i + 1];
        hop.tune = tune;
        if (hop.hz === 390450000) {
          const times = result.report.decodeTimes ?? [];
          const matches = result.report.decoded.slice(hop.decodedStartIndex, end).flatMap((line, offset) => {
            const at = times[hop.decodedStartIndex + offset];
            return at >= (tune?.enqueuedAt ?? Infinity) && /Sync: \+P25p1.*WACN: BEE00; SYS: C7B; NAC\/CC: C7F; RFSS: 001; Site: 014;.*TSBK/.test(line) ? [at] : [];
          });
          hop.expectedTsbkLines = matches.length;
          hop.relocked = matches.length > 0;
          if (hop.relocked) hop.firstExpectedTsbkAfterEnqueueMs = matches[0] - tune.enqueuedAt;
        }
      }
    }
  }
  await send('Browser.close').catch(() => {});
} catch (error) {
  result.error = String(error);
  process.exitCode = 1;
} finally {
  websocket?.close();
  if (result.error) proc.kill();
  await Promise.race([exited, sleep(3000)]);
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill();
    await exited;
  }
  const json = JSON.stringify(result, null, 2) + '\n';
  const durationSuffix = source === 'synthetic' ? '' : `-${duration}s`;
  const hopSuffix = source === 'retunes' && strategy ? `-${hopCount}hops` : '';
  const file = `radio-${browser}-${source}-${bandwidth}-${rate}${durationSuffix}${strategy ? `-${strategy}` : ''}${hopSuffix}.json`;
  writeFileSync(new URL(file, import.meta.url), json);
  console.log(JSON.stringify({ file, error: result.error, latency: result.latency, hops: result.hops }));
}
