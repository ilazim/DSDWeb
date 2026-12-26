// SPDX-License-Identifier: GPL-3.0-or-later

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser, type BrowserContext } from '@playwright/test';
import type {} from './host-page';
import { liveWindowMs, ReceiverAcceptance, type DmrAcceptance } from './receiver-acceptance';

const [bridge, runner, config, appDir, pageFiles, stateDir, certFile, keyFile, fingerprint, endpoint, admin, profile, audioMode, receiverAction, receiverDistro, acceptanceMode, liveSeconds] = process.argv.slice(2);
const distro = receiverDistro === '-' ? undefined : receiverDistro;
if (![bridge, runner, config, appDir, pageFiles, stateDir, certFile, keyFile, fingerprint, endpoint, admin, profile].every(Boolean)) {
  throw new Error('See server/lan/README.md for the launcher arguments.');
}

function loopback(value: string) {
  const url = new URL(value);
  if (url.origin !== value || url.protocol !== 'https:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('This LAN host launcher requires explicit HTTPS loopback origins.');
  }
  return url;
}

const bridgeUrl = loopback(endpoint!), adminUrl = loopback(admin!);
if (bridgeUrl.port === adminUrl.port || !/^[A-Za-z0-9+/]{43}=$/.test(fingerprint!)) {
  throw new Error('Use distinct ports and the test certificate’s SHA-256 SPKI pin.');
}

const state = resolve(stateDir!);
const clearPcm = audioMode === '--clear-pcm';
if (receiverAction !== 'replay' && receiverAction !== 'receive') throw new Error('Select replay or receive.');
const action = receiverAction;
const acceptance: DmrAcceptance | undefined = acceptanceMode === 'live'
  ? { source: 'rtl-sdr', cc: 1, tg: 1, limitMs: liveWindowMs(liveSeconds) }
  : acceptanceMode === 'fixture' ? { source: 'iq', cc: 2, tg: 100, limitMs: 15_000 } : undefined;
if ((acceptanceMode && !acceptance) || (acceptance && (!clearPcm || distro || (action === 'receive') !== (acceptanceMode === 'live')))) {
  throw new Error('Acceptance requires the matching Windows receiver and clear audio.');
}
if (acceptance?.source === 'rtl-sdr') {
  const text = await readFile(config!, 'utf8');
  const settings = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.startsWith('timeout_seconds='));
  if (settings.length !== 1 || settings[0] !== `timeout_seconds=${acceptance.limitMs / 1000}`) {
    throw new Error('The receiver timeout must match the live acceptance window.');
  }
}
const commands = ['issue', 'issue-audio', 'revoke', 'counts', 'receiver-counts', action, 'stop'] as const;
const commandPath = (command: typeof commands[number], suffix: string) => join(state, `${command}.${suffix}`);
const inviteFile = join(state, 'invite.key');
await access(state, constants.R_OK | constants.W_OK);
for (const path of [inviteFile, join(state, 'ready'), ...commands.flatMap((command) => ['request', 'done'].map((suffix) => commandPath(command, suffix)))]) {
  if (await access(path).then(() => true, () => false)) throw new Error('Use a fresh private command directory.');
}

const [cert, key, hostHtml, hostScript] = await Promise.all([
  readFile(certFile!), readFile(keyFile!), readFile(join(pageFiles!, 'host.html')), readFile(join(pageFiles!, 'host-page.js')),
]);
const adminServer = createServer({ cert, key }, (req, res) => {
  if (req.headers.host !== adminUrl.host || req.method !== 'GET') { res.writeHead(404).end(); return; }
  const page = req.url === '/';
  if (!page && req.url !== '/host-page.js') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': page ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; connect-src ${bridgeUrl.origin}; frame-ancestors 'none'; form-action 'none'`,
  }).end(page ? hostHtml : hostScript);
});

let hostBrowser: BrowserContext | undefined;
let browser: Browser | undefined;
let bridgeProcess: ChildProcess | undefined;
let decoder: ChildProcess | undefined;
let inviteId: string | undefined;
let stopping = false;
let decoderDone: Promise<void> | undefined;
let receiver: ReceiverAcceptance | undefined;
let terminateReceiver: (() => Promise<void>) | undefined;

function whenExit(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((done) => { child.once('exit', () => done()); child.once('error', () => done()); });
}

async function stopProcess(child: ChildProcess | undefined, tree = false) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = whenExit(child);
  if (tree && process.platform === 'win32' && child.pid) {
    // Windows TerminateProcess on the receiver alone would bypass Rust's cleanup.
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
  } else {
    child.kill('SIGTERM');
  }
  await Promise.race([exited, sleep(3000, undefined, { ref: false })]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

let exitCode = 0;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

try {
  await new Promise<void>((ok, fail) => {
    adminServer.once('error', fail);
    adminServer.listen(Number(adminUrl.port), '127.0.0.1', ok);
  });
  bridgeProcess = spawn(bridge!, ['-lan-listen', bridgeUrl.host, '-lan-cert', certFile!, '-lan-key', keyFile!,
    '-origin', bridgeUrl.origin, '-lan-app', appDir!, '-lan-app-origin', adminUrl.origin],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  // The bridge emits its host token on stdout. Use it in memory, never inherit or log that stream.
  const bridgeLines = createInterface({ input: bridgeProcess.stdout! });
  const token = await Promise.race([
    new Promise<string>((ok, fail) => {
      bridgeProcess!.once('error', fail);
      bridgeLines.on('line', (line) => {
        const match = /^Host token: ([A-Za-z0-9_-]{32})$/.exec(line);
        if (match) ok(match[1]!);
      });
      bridgeLines.once('close', () => fail(new Error('LAN bridge stopped.')));
    }),
    sleep(5000, undefined, { ref: false }).then(() => { throw new Error('LAN bridge did not start.'); }),
  ]);
  await new Promise<void>((ok, fail) => {
    // Validate HTTPS using the supplied local certificate and check the bridge is actually listening.
    const attempt = () => {
      const probe = request(bridgeUrl, { ca: cert, timeout: 1000 }, (response) => { response.resume(); ok(); });
      probe.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ECONNREFUSED' && bridgeProcess?.exitCode === null && Date.now() < deadline) setTimeout(attempt, 50);
        else fail(error);
      }).once('timeout', () => probe.destroy(new Error('LAN bridge HTTPS probe timed out.')));
      probe.end();
    };
    const deadline = Date.now() + 3000;
    attempt();
  });

  const browserOptions = {
    // The dedicated unattended sender may need the Web Audio fallback sink.
    channel: 'chrome', headless: true, args: [`--ignore-certificate-errors-spki-list=${fingerprint}`, '--disable-background-networking',
      ...(clearPcm ? ['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling'] : [])],
  };
  if (acceptance) {
    browser = await chromium.launch(browserOptions);
    hostBrowser = await browser.newContext({ acceptDownloads: false });
  } else {
    hostBrowser = await chromium.launchPersistentContext(resolve(profile!), browserOptions);
  }
  await hostBrowser.route('**/*', (route) => {
    const origin = new URL(route.request().url()).origin;
    return origin === adminUrl.origin || origin === bridgeUrl.origin ? route.continue() : route.abort();
  });
  const page = hostBrowser.pages()[0] ?? await hostBrowser.newPage();
  await page.goto(adminUrl.origin);
  await page.waitForFunction(() => Boolean(window.startHeadlessLan));
  const hostToken = token;
  await page.evaluate(async ({ endpoint, token, clearPcm, acceptance }) => {
    window.headlessLan = await window.startHeadlessLan(endpoint, token, 'Headless receiver', clearPcm, acceptance);
  }, { endpoint: endpoint!, token: hostToken, clearPcm, acceptance });
  await page.waitForFunction(() => window.headlessLan?.ready());

  async function take(command: typeof commands[number]) {
    const path = commandPath(command, 'request');
    try { await unlink(path); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  async function acknowledge(command: typeof commands[number], value: unknown = true) {
    const temporary = commandPath(command, 'pending');
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, commandPath(command, 'done'));
  }

  function startReceiver() {
    if (decoder || receiver) throw new Error('This receiver is already running or has completed its one attempt.');
    const args = [action, '--config', config!, clearPcm ? '--clear-pcm' : '--telemetry'];
    const child = spawn(distro ? 'wsl.exe' : runner!, distro ? ['-d', distro, '--exec', runner!, ...args] : args,
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    decoder = child;
    const observed = acceptance && (receiver = new ReceiverAcceptance(acceptance));
    let stopRequested = false;
    let stopTask: Promise<void> | undefined;
    const stop = () => {
      stopRequested = true;
      return stopTask ??= stopProcess(child, true);
    };
    terminateReceiver = stop;
    const deadline = acceptance && setTimeout(() => { void stop(); }, acceptance.limitMs + 3000);
    const out = createInterface({ input: child.stdout! });
    const outputClosed = new Promise<void>((done) => out.once('close', done));
    // Drain stdout even if Playwright is busy. Only keep a bounded, serialized set of pending deliveries.
    const pending: { line: string; slot?: number }[] = [];
    let delivery: Promise<void> | undefined;
    let rejected = false;
    out.once('error', () => {
      rejected = true;
      out.close();
      void stop();
    });
    out.on('line', (line) => {
      if (rejected || stopping || stopRequested) return;
      if (line.length > 128 * 1024 || pending.length >= 128) {
        rejected = true;
        void stop();
        return;
      }
      let frame;
      try {
        frame = JSON.parse(line);
        if (!frame || typeof frame !== 'object') throw new Error('Invalid receiver frame.');
        observed?.observe(frame);
      }
      catch {
        rejected = true;
        void stop();
        return;
      }
      if (frame.type === 'clear-pcm-reset' || (frame.type === 'health' && (!frame.up || frame.recovery))) {
        for (let i = pending.length - 1; i >= 0; i--) {
          const slot = pending[i]!.slot;
          if (slot !== undefined && (frame.slot === undefined || slot === frame.slot)) pending.splice(i, 1);
        }
      }
      pending.push({ line, slot: frame.type === 'clear-pcm' ? frame.slot : undefined });
      if (delivery) return;
      delivery = (async () => {
        while (!rejected && !stopping && !stopRequested && pending.length) {
          const batch = pending.splice(0, 8).map(({ line }) => line);
          await page.evaluate((lines) => { for (const line of lines) window.headlessLan.ingest(line); }, batch);
        }
      })().catch(() => {
        rejected = true;
        void stop();
      }).finally(() => { delivery = undefined; });
    });
    decoderDone = (async () => {
      await whenExit(child);
      if (deadline) clearTimeout(deadline);
      await outputClosed;
      await delivery;
      await page.evaluate(() => window.headlessLan.receiverEnded()).catch(() => undefined);
      observed?.finish(child.exitCode, stopRequested);
      if (!stopping) await acknowledge(action, observed ? { ok: !rejected, receiver: observed.snapshot() }
        : { ok: child.exitCode === 0 && !rejected });
      decoder = undefined;
    })();
  }

  await writeFile(join(state, 'ready'), '', { flag: 'wx', mode: 0o600 });
  while (!stopping) {
    if (await take('stop')) break;
    for (const command of acceptance ? ['issue-audio'] as const : ['issue', 'issue-audio'] as const) {
      if (!await take(command)) continue;
      if (inviteId) throw new Error('Revoke the previous invite before issuing another.');
      const invite = await page.evaluate((listen) => window.headlessLan.issue(listen), command === 'issue-audio');
      inviteId = invite.id;
      await writeFile(inviteFile, invite.key, { flag: 'wx', mode: 0o600 });
      await acknowledge(command);
    }
    if (await take('revoke')) {
      if (inviteId) {
        await page.evaluate((id) => window.headlessLan.revoke(id), inviteId);
        await unlink(inviteFile);
        inviteId = undefined;
      }
      await acknowledge('revoke');
    }
    if (await take('counts')) await acknowledge('counts', await page.evaluate(() => window.headlessLan.counts()));
    if (acceptance && await take('receiver-counts')) await acknowledge('receiver-counts', receiver?.snapshot() ?? null);
    if (await take(action)) {
      if (acceptance && (!inviteId || (await page.evaluate(() => window.headlessLan.counts())).connected !== 1)) {
        throw new Error('Pair the clear audio listener before starting reception.');
      }
      startReceiver();
    }
    if (bridgeProcess.exitCode !== null || page.isClosed()) throw new Error('LAN bridge or host transport stopped.');
    await sleep(100);
  }
  stopping = true;
  if (decoder) await terminateReceiver?.();
  if (inviteId) {
    await page.evaluate((id) => window.headlessLan.revoke(id), inviteId);
    await unlink(inviteFile);
  }
  await page.evaluate(() => window.headlessLan.close());
} catch {
  // Do not let Playwright or an SDP error put private launch arguments or invites in a log.
  console.error('Local LAN host stopped before completing an operation. Check the bridge, certificate, app build and command directory.');
  exitCode = 1;
} finally {
  stopping = true;
  if (decoder) await terminateReceiver?.();
  await decoderDone?.catch(() => undefined);
  await hostBrowser?.close();
  await browser?.close();
  await stopProcess(bridgeProcess);
  adminServer.close();
  await unlink(inviteFile).catch(() => undefined);
  process.exitCode = exitCode;
}
