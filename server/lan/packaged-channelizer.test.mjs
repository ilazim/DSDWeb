// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const packagePath = process.env.DSDWEB_CHANNELIZER_PACKAGE;
const endpoint = 'https://127.0.0.1:18966';

function fetchLocal(path, ca) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, endpoint), { ca, timeout: 1000 }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) });
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.once('timeout', () => req.destroy(new Error('Local HTTPS request timed out.')));
    req.end();
  });
}

test('the archived app bridge serves the channelizer worker and its working kernel', { skip: !packagePath, timeout: 30_000 }, async () => {
  const cert = process.env.DSDWEB_CHANNELIZER_CERT;
  const key = process.env.DSDWEB_CHANNELIZER_KEY;
  const probe = process.env.DSDWEB_CHANNELIZER_PROBE;
  const certificate = await readFile(cert);
  const pin = createHash('sha256').update(new X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const { chromium } = await import('@playwright/test');
  const assets = await readdir(join(packagePath, 'web', 'assets'));
  const worker = assets.find((name) => /^channelizer\.worker-[\w-]+\.js$/.test(name));
  const kernel = assets.find((name) => /^channelizer-[\w-]+\.wasm$/.test(name));
  assert(worker && kernel, 'The extracted browser build must contain the channelizer assets.');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const bridge = spawn(join(packagePath, 'bin', `dsdweb-bridge${suffix}`), [
    '-lan-listen', '127.0.0.1:18966', '-lan-cert', cert, '-lan-key', key, '-lan-app', join(packagePath, 'web'), '-origin', endpoint,
  ], { windowsHide: true, stdio: 'ignore' });
  const exited = once(bridge, 'exit');
  void exited.catch(() => undefined);
  let browser;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 40 && !ready && bridge.exitCode === null; attempt++) {
      ready = await fetchLocal('/', certificate).then(({ status }) => status === 200, () => false);
      if (!ready) await delay(100);
    }
    assert(ready && bridge.exitCode === null, 'The package HTTPS bridge did not start.');
    browser = await chromium.launch({ ...(suffix && { channel: 'chrome' }), headless: true,
      args: [`--ignore-certificate-errors-spki-list=${pin}`, '--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(`${endpoint}/?remote=1`);
    // The same rebuilt app must still load its normal remote guest entry.
    await page.getByRole('heading', { name: 'Connect with an invite', exact: true }).waitFor({ timeout: 8000 });
    await page.getByLabel('Invite key or link').waitFor({ timeout: 5000 });
    await page.addScriptTag({ path: probe });
    const responses = [];
    context.on('response', (response) => { responses.push(response); });
    const { peak, ...block } = await page.evaluate((name) => window.runPackagedChannelizer(`/assets/${name}`), worker);
    assert.deepEqual(block, { count: 960, samplePos: 120, gap: true, rateHz: 48_000, centerHz: 850_000_000, epoch: 4, generation: 19 });
    assert(peak > 0.02, 'The synthetic carrier must have nonzero energy.');
    const wasm = responses.find((response) => response.url() === `${endpoint}/assets/${kernel}`);
    assert.equal(wasm?.status(), 200);
    assert.equal(wasm.headers()['content-type'], 'application/wasm');
    // The probe has terminated the worker after it emitted samples; Chromium
    // no longer exposes that worker's response body to Playwright.
    const served = await fetchLocal(`/assets/${kernel}`, certificate);
    assert.equal(served.status, 200);
    assert.deepEqual(served.body, await readFile(join(packagePath, 'web', 'assets', kernel)));
    console.log(`Archived channelizer worker fetched its Wasm and emitted ${block.count} complex samples at ${block.rateHz} Hz.`);
  } finally {
    try { await browser?.close(); } finally {
      if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
      await exited;
    }
  }
});
