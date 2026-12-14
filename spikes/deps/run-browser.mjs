// Opens spikes/deps/browser.html in headless Chrome and Edge through the DevTools protocol
// (no extra packages) and prints the decode results from each.
//   node spikes/deps/run-browser.mjs [--cpu-throttle N]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const throttleArg = process.argv.indexOf('--cpu-throttle');
const throttle = throttleArg > 0 ? Number(process.argv[throttleArg + 1]) : 1;
const pageUrl = 'http://localhost:8788/spikes/deps/browser.html';
const out = join(root, 'spikes/deps/results');
const compare = join(out, 'compare');
mkdirSync(compare, { recursive: true });
const browsers = [
  ['Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
  ['Edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function devtoolsUrl(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error('browser did not open its DevTools port');
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const ready = new Promise((r) => (ws.onopen = r));
  const send = async (method, params = {}) => {
    await ready;
    const msgId = ++id;
    ws.send(JSON.stringify({ id: msgId, method, params }));
    return new Promise((r) => pending.set(msgId, r));
  };
  return { send, close: () => ws.close() };
}

async function runIn(name, exe, port) {
  const profile = mkdtempSync(join(tmpdir(), 'dsdweb-'));
  const proc = spawn(exe, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank',
  ], { stdio: 'ignore' });
  try {
    const c = cdp(await devtoolsUrl(port));
    if (throttle > 1) await c.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    await c.send('Page.navigate', { url: pageUrl });
    const t0 = Date.now();
    let data = null;
    while (Date.now() - t0 < 600_000) {
      await sleep(1000);
      const r = await c.send('Runtime.evaluate', { expression: 'JSON.stringify(window.__results ?? null)', returnByValue: true });
      const v = r.result?.result?.value;
      if (v && v !== 'null') { data = JSON.parse(v); break; }
    }
    c.close();
    return data;
  } finally {
    proc.kill();
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

const all = {};
let port = 9311;
for (const [name, exe] of browsers) {
  let data;
  try {
    data = await runIn(name, exe, port);
  } catch (error) {
    console.error(`${name}: ${error}`);
    data = null;
  }
  port++;
  all[name] = data;
  if (!data) { console.log(`${name}: no result (timed out)`); continue; }
  console.log(`\n${name}${throttle > 1 ? ` (CPU throttled ${throttle}x)` : ''}: ${data.env}`);
  for (const r of data.results) {
    if (r.voice) {
      writeFileSync(join(compare, `${r.fixture}.${name}.pcm`), Buffer.from(r.pcm, 'base64'));
      writeFileSync(join(compare, `${r.fixture}.${name}.log`), r.log);
      delete r.pcm;
      delete r.log;
    }
    console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label.padEnd(26)} ${String(r.matches).padStart(4)}/${r.minMatches}  ${r.radioS.toFixed(1)} s radio in ${(r.ms / 1000).toFixed(2)} s  (${r.speed.toFixed(1)}x real time)${r.voice ? `  ${r.pcmBytes} PCM bytes` : ''}`);
  }
}
writeFileSync(join(out, `browser${throttle > 1 ? `-throttle${throttle}` : ''}.json`), JSON.stringify(all, null, 2));
process.exitCode = Object.values(all).every((data) => data?.results.every((r) => r.pass)) ? 0 : 1;
