// Attempt the Chromium CDP chooser, then close the browser so the saved profile can be reused.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const browser = process.argv[2];
const configs = {
  chrome: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 9321],
  edge: ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 9322],
};
if (!configs[browser]) throw new Error('Usage: node spikes/rtl/permission.mjs chrome|edge');
const [exe, port] = configs[browser];
const url = 'http://localhost:8789/spikes/rtl/connect.html';
const profile = resolve('spikes/rtl/profiles', browser);
const proc = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const output = {};
let ws;

async function pageEndpoint() {
  for (let i = 0; i < 50; i++) {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = tabs.find(tab => tab.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error('No CDP page endpoint');
}

try {
  ws = new WebSocket(await pageEndpoint());
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let id = 0;
  let prompt;
  ws.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);
    if (reply.method === 'DeviceAccess.deviceRequestPrompted') prompt = reply.params;
  });
  async function send(method, params = {}) {
    const requestId = ++id;
    const response = new Promise(resolve => pending.set(requestId, resolve));
    ws.send(JSON.stringify({ id: requestId, method, params }));
    const timeout = AbortSignal.timeout(4000);
    try {
      return await Promise.race([response, new Promise((_, reject) => {
        timeout.addEventListener('abort', () => reject(new Error(`CDP timeout: ${method}`)), { once: true });
      })]);
    } finally {
      pending.delete(requestId);
    }
  }
  async function evaluate(expression) {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true });
    return reply.result?.result?.value;
  }
  output.enable = await send('DeviceAccess.enable');
  await send('Page.navigate', { url });
  let point;
  for (let i = 0; i < 30; i++) {
    point = await evaluate(`(() => {
      const button = document.querySelector('#connect');
      if (!window.rtlResult || button?.disabled) return null;
      const { x, y, width, height } = button.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    })()`);
    if (point) break;
    await sleep(200);
  }
  if (!point) throw new Error('Connect page did not initialize');
  output.before = await evaluate('window.rtlResult');
  if (!output.before?.granted) {
    output.click = [];
    for (const type of ['mousePressed', 'mouseReleased']) {
      output.click.push(await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }));
    }
    for (let i = 0; i < 20 && !prompt?.devices?.length; i++) await sleep(200);
    if (!prompt) {
      output.activation = await send('Runtime.evaluate', {
        expression: 'document.querySelector("#connect").click()', userGesture: true,
      });
      for (let i = 0; i < 10 && !prompt?.devices?.length; i++) await sleep(200);
    }
    output.prompt = prompt ?? null;
    const candidate = prompt?.devices?.find(device => /rtl|realtek|bulk-in/i.test(device.name));
    if (candidate) {
      output.select = await send('DeviceAccess.selectPrompt', { id: prompt.id, deviceId: candidate.id });
      for (let i = 0; i < 40 && await evaluate('document.querySelector("#connect").disabled'); i++) await sleep(200);
    } else if (prompt) {
      output.cancel = await send('DeviceAccess.cancelPrompt', { id: prompt.id });
    }
  }
  output.after = await evaluate('window.rtlResult');
  output.dom = await evaluate('document.querySelector("#status").textContent');
  output.close = await send('Browser.close').catch(() => null);
} catch (error) {
  output.error = String(error);
  process.exitCode = 1;
} finally {
  ws?.close();
  if (!output.close) proc.kill();
  const json = JSON.stringify(output, null, 2) + '\n';
  writeFileSync(new URL(`permission-${browser}.json`, import.meta.url), json);
  console.log(json);
}
