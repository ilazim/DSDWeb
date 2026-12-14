import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { decodeSummary, replayArgs } from './cases.mjs';

const { values: opts } = parseArgs({ options: {
  runtime: { type: 'string', default: 'native,node,chrome,edge' },
  pacing: { type: 'string', default: 'fast' }, mode: { type: 'string', default: 'p25,dmr,tetra' },
  rate: { type: 'string', default: '1024000,2048000,2400000' }, seconds: { type: 'string', default: '120' },
  cap: { type: 'string', default: '0' }, tag: { type: 'string', default: 'baseline' },
  web: { type: 'string', default: '/build/wasm/web/dsd-neo.mjs' }, isolation: { type: 'boolean' },
} });
const browsers = {
  chrome: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 9331],
  edge: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 9332],
};
const dir = 'spikes/perf';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quote = (s) => `"${s}"`;
mkdirSync(`${dir}/profiles`, { recursive: true });
mkdirSync(`${dir}/runs`, { recursive: true });
if (!opts.isolation && !process.env.OPENCHAMBER_HEAVY_RUN_TICKET) throw new Error('Claim a heavy-run slot first');

function startJob(command, cap = 0) {
  const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${dir}/job.ps1`]);
  let err = '';
  proc.stderr.on('data', (chunk) => { err += chunk; });
  proc.stdin.on('error', () => {});
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  proc.stdin.write(JSON.stringify({ command, cap: Math.round(cap * 100) }) + '\n');
  const closed = new Promise((r) => proc.once('close', r));
  return {
    async sample() {
      proc.stdin.write('sample\n');
      const { value, done } = await lines.next();
      if (done) throw new Error(`Job helper exited: ${err}`);
      return JSON.parse(value);
    },
    async close() { proc.stdin.end('quit\n'); await closed; },
  };
}

async function connect(port) {
  let target;
  for (let i = 0; i < 150; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((entry) => entry.type === 'page');
      if (target) break;
    } catch {}
    await sleep(200);
  }
  if (!target) throw new Error('No DevTools page');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
  const pending = new Map();
  let id = 0;
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    const handler = pending.get(msg.id);
    if (handler) {
      pending.delete(msg.id);
      if (msg.error) handler.reject(new Error(msg.error.message));
      else handler.resolve(msg.result);
    }
  };
  socket.onclose = () => {
    for (const { reject } of pending.values()) reject(new Error('DevTools disconnected'));
    pending.clear();
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    const msg = { id: ++id, method, params };
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify(msg));
  });
  return {
    send, close: () => socket.close(),
    async eval(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    },
  };
}

async function browserRun(runtime, stem, mode, cap) {
  const [exe, port] = browsers[runtime];
  const profile = resolve(`${dir}/profiles/${runtime}-${process.pid}-${Date.now()}`);
  const args = ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', 'about:blank'];
  const job = startJob([exe, ...args].map(quote).join(' '), cap);
  let cdp;
  try {
    await job.sample();
    cdp = await connect(port);
    await cdp.send('Page.navigate', { url: 'http://localhost:8790/spikes/perf/browser.html' });
    let environment;
    for (let i = 0; i < 100 && !environment; i++) {
      await sleep(100);
      environment = await cdp.eval('window.environment');
    }
    if (opts.isolation) return { environment };
    if (!environment?.isolated || environment.sharedArrayBuffer !== 'function') throw new Error('Isolation unavailable');
    await cdp.eval(`prepare(${JSON.stringify(stem)}, ${JSON.stringify(opts.web)})`);
    const samples = [await job.sample()];
    let settled = false;
    const decode = cdp.eval(`decode(${JSON.stringify(mode)}, ${JSON.stringify(opts.pacing)})`);
    const finished = decode.then(() => { settled = true; }, () => { settled = true; });
    const deadline = Date.now() + Math.max(60, Number(opts.seconds) * 3) * 1000;
    while (!settled && Date.now() < deadline) {
      await Promise.race([finished, sleep(1000)]);
      samples.push(await job.sample());
    }
    if (!settled) throw new Error('Decode timed out');
    const result = await decode;
    const cpuS = samples.at(-1).cpuS - samples[0].cpuS;
    // Ignore partial edge samples for the one-second peak.
    const peakCorePct = Math.max(0, ...samples.slice(0, -1).slice(1).map((s, i) =>
      100 * (s.cpuS - samples[i].cpuS) / (s.elapsedS - samples[i].elapsedS)));
    return { ...result, environment, cpuS, peakCorePct, cpuSamples: samples };
  } finally {
    cdp?.close();
    await job.close();
  }
}

async function cliRun(runtime, stem, mode, logPath) {
  const args = replayArgs(mode, resolve(`${dir}/data/${stem}.iq.json`), opts.pacing);
  const command = runtime === 'native'
    ? [resolve('spikes/engine/downloads/dsd-neo-win/bin/dsd-neo.exe'), ...args]
    : [process.execPath, resolve('build/wasm/dsdneo/apps/dsd-cli/dsd-neo.js'), ...args];
  // The cmd wrapper and all descendants are counted in the same job.
  const job = startJob(`cmd.exe /d /s /c "${command.map(quote).join(' ')} >${quote(resolve(logPath))} 2>&1"`);
  try {
    let last = await job.sample();
    while (last.active && last.elapsedS < Math.max(60, Number(opts.seconds) * 3)) {
      await sleep(25);
      last = await job.sample();
    }
    if (last.active) throw new Error('Decode timed out');
    const log = readFileSync(logPath, 'utf8');
    return { ...decodeSummary(mode, log), cpuS: last.cpuS, wallS: last.elapsedS, exitCode: last.exitCode };
  } finally {
    await job.close();
  }
}

for (const runtime of opts.runtime.split(',')) {
  if (opts.isolation) {
    const result = await browserRun(runtime, null, null, 0);
    writeFileSync(`${dir}/runs/${runtime}-isolation.json`, JSON.stringify(result, null, 2));
    console.log(runtime, result);
    continue;
  }
  for (const mode of opts.mode.split(',')) {
    for (const rate of opts.rate.split(',')) {
      for (const cap of opts.cap.split(',').map(Number)) {
        const stem = `${mode}-${rate}-${opts.seconds}s`;
        const path = `${dir}/runs/${opts.tag}-${runtime}-${opts.pacing}-${stem}-cap${cap}`;
        try {
          const result = runtime in browsers
            ? await browserRun(runtime, stem, mode, cap)
            : await cliRun(runtime, stem, mode, `${path}.log`);
          if (result.log !== undefined) writeFileSync(`${path}.log`, result.log);
          delete result.log;
          const row = { runtime, mode, rate: Number(rate), pacing: opts.pacing, cap, radioS: Number(opts.seconds),
            ...result, speed: Number(opts.seconds) / result.wallS, cpuPerRadioS: result.cpuS / Number(opts.seconds),
            avgCorePct: result.cpuS / result.wallS * 100, pass: result.exitCode === 0 && result.matches > 0 &&
              result.samples === Number(rate) * Number(opts.seconds) };
          if (opts.pacing === 'realtime') row.keptPace = row.pass && row.wallS <= row.radioS * 1.01;
          writeFileSync(`${path}.json`, JSON.stringify(row, null, 2));
          if (!row.pass) process.exitCode = 1;
          const status = !row.pass ? 'FAIL' : row.keptPace === false ? 'DECODE OK, BEHIND REAL TIME' : 'PASS';
          console.log(path, status, row.speed.toFixed(3), row.cpuPerRadioS.toFixed(3));
        } catch (error) {
          writeFileSync(`${path}.json`, JSON.stringify({ error: String(error) }, null, 2));
          console.error(path, error);
          process.exitCode = 1;
        }
      }
    }
  }
}
