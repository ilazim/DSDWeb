// SPDX-License-Identifier: GPL-3.0-or-later

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, request, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser, type BrowserContext } from '@playwright/test';
import type {} from './host-page';
import { liveWindowMs, ReceiverAcceptance, type DmrAcceptance } from './receiver-acceptance';
import { bridgeAddress, checkCertificate, httpsOrigin } from './host-network';
import { fromAdminPage, hostedControl, readHostedConfig } from './hosted-control';

const [bridge, runner, config, appDir, pageFiles, stateDir, certFile, keyFile, fingerprint, endpoint, admin, profile, audioMode,
  receiverAction, receiverDistro, acceptanceMode, liveSeconds, lanAddress, lanCert, lanKey, lanCa, run, hostConfig,
  browserChannel] = process.argv.slice(2);
const distro = receiverDistro === '-' ? undefined : receiverDistro;
const packaged = process.env.DSDWEB_PACKAGED_HOST === '1';
const fullChromium = packaged && process.platform === 'linux' && browserChannel === 'chromium';
if (packaged && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(run ?? '')) throw new Error('Missing command mailbox session.');
if (![bridge, runner, config, appDir, pageFiles, stateDir, certFile, keyFile, fingerprint, endpoint, admin, profile].every(Boolean)) {
  throw new Error('See server/lan/README.md for the launcher arguments.');
}

const bridgeUrl = httpsOrigin(endpoint!), adminUrl = httpsOrigin(admin!, true);
const bind = bridgeAddress(bridgeUrl, lanAddress, adminUrl);
// Some private virtual LANs route UDP but not multicast DNS between peers.
const numericIce = packaged && !!lanAddress && process.env.DSDWEB_LAN_NUMERIC_ICE === '1';
if (!!lanAddress !== !!lanCert || !!lanAddress !== !!lanKey || (lanCa && !lanAddress)
  || !/^[A-Za-z0-9+/]{43}=$/.test(fingerprint!)) throw new Error('Supply complete LAN TLS inputs and the admin SPKI pin.');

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
const issueCommands = ['issue', 'issue-audio', 'issue-dual', 'issue-dual-audio'] as const;
const commands = [...issueCommands, 'revoke', 'counts', 'routes', 'receiver-counts', action, 'stop'] as const;
const commandPath = (command: typeof commands[number], suffix: string) =>
  join(state, `${packaged && command !== 'stop' ? `run-${run}.` : ''}${command}.${suffix}`);
const inviteFile = join(state, 'invite.key');
const pendingInvite = join(state, 'invite.key.pending');
await access(state, constants.R_OK | constants.W_OK);
for (const path of [inviteFile, join(state, 'ready'), ...commands.filter((command) => !packaged || command !== 'stop')
  .flatMap((command) => ['request', 'done'].map((suffix) => commandPath(command, suffix)))]) {
  if (await access(path).then(() => true, () => false)) throw new Error('Use a fresh private command directory.');
}

const [cert, key, hostHtml, hostScript, lanCertificate, lanPrivateKey, lanTrust] = await Promise.all([
  readFile(certFile!), readFile(keyFile!), readFile(join(pageFiles!, 'host.html')), readFile(join(pageFiles!, 'host-page.js')),
  lanCert ? readFile(lanCert) : undefined, lanKey ? readFile(lanKey) : undefined, lanCa ? readFile(lanCa) : undefined,
]);
checkCertificate(cert, key, adminUrl.hostname);
if (lanCertificate && lanPrivateKey) checkCertificate(lanCertificate, lanPrivateKey, bridgeUrl.hostname);
const bridgeRequest = (path: string, options: RequestOptions, callback: Parameters<typeof request>[2]) => {
  const url = new URL(path, bridgeUrl);
  return request(url, { ...options, ca: lanAddress ? lanTrust || undefined : cert,
    // Use the explicit bind address locally while TLS still checks the advertised hostname.
    ...(lanAddress && { hostname: lanAddress, servername: isIP(bridgeUrl.hostname) ? '' : bridgeUrl.hostname,
      checkServerIdentity: (_, peer) => checkServerIdentity(bridgeUrl.hostname, peer) }),
  }, callback);
};
let hostToken: string | undefined;
const adminServer = createServer({ cert, key }, (req, res) => {
  if (req.headers.host !== adminUrl.host) { res.writeHead(404).end(); return; }
  if (lanAddress && req.method === 'POST' && req.headers.origin === adminUrl.origin && hostToken
    && req.headers.authorization === `Bearer ${hostToken}`
    && /^\/lan-pair\/(?:offers|answer\/[A-Za-z0-9_-]{22})$/.test(req.url ?? '')) {
    const upstream = bridgeRequest(req.url!, { method: 'POST', headers: { Origin: adminUrl.origin,
      Authorization: req.headers.authorization, 'Content-Type': 'text/plain; charset=utf-8' }, timeout: 4000 }, (response) => {
      res.writeHead(response.statusCode ?? 502, { 'Cache-Control': 'no-store' });
      response.pipe(res);
    });
    upstream.once('timeout', () => upstream.destroy());
    upstream.once('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
    return;
  }
  if (req.method !== 'GET') { res.writeHead(404).end(); return; }
  const page = req.url === '/';
  if (!page && req.url !== '/host-page.js') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': page ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; connect-src ${lanAddress ? "'self'" : bridgeUrl.origin}; frame-ancestors 'none'; form-action 'none'`,
  }).end(page ? hostHtml : hostScript);
});

let hostBrowser: BrowserContext | undefined;
let browser: Browser | undefined;
let bridgeProcess: ChildProcess | undefined;
let decoder: ChildProcess | undefined;
let issued = false;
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
let stage = 'opening loopback admin';
const hostedLifetime = new AbortController();
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

async function profileBinding() {
  const directory = resolve(profile!);
  const path = join(state, 'host-profile.json');
  const binding = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  if (binding && (!binding.isFile() || (process.getuid && (binding.uid !== process.getuid() || (binding.mode & 0o077))))) {
    throw new Error('The durable host binding must be a private regular file.');
  }
  const origins = { version: 1, admin: adminUrl.origin, endpoint: bridgeUrl.origin };
  let key: string | null = null;
  if (binding) {
    const stored = JSON.parse(await readFile(path, 'utf8'));
    if (stored.version !== origins.version || stored.admin !== origins.admin || stored.endpoint !== origins.endpoint) {
      console.error('The durable profile does not match the configured HTTPS origins. Restore the original origins or provision a new private state directory.');
      throw new Error('Invalid host profile binding.');
    }
    if (typeof stored.key !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(stored.key)) throw new Error('Invalid host profile identity.');
    key = stored.key;
  } else if (await lstat(directory).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) {
    // An existing Chromium profile without a binding could hold an identity at
    // another origin. Do not open it as a newly provisioned receiver.
    throw new Error('The existing profile has no validated binding.');
  }
  if (binding) {
    const info = await lstat(directory);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Use a dedicated private Chromium profile within the state directory.');
    }
  }
  return { path, directory, origins, key };
}

try {
  stage = 'checking private host profile';
  const durable = packaged ? await profileBinding() : undefined;
  let hosted: Awaited<ReturnType<typeof readHostedConfig>> | undefined;
  if (hostConfig) {
    stage = 'checking hosted receiver configuration and binding';
    if (!durable?.key) throw new Error('Provision the local receiver profile before enabling hosted access.');
    hosted = await readHostedConfig(hostConfig, appDir!, bridgeUrl.origin, adminUrl.origin);
    if (hosted.guestOrigin && !lanAddress) throw new Error('The guest app origin requires an explicit LAN bind.');
    if (hosted.hostKey !== durable.key) throw new Error('The configured receiver key differs from the private profile binding.');
  }
  stage = 'opening loopback admin';
  await new Promise<void>((ok, fail) => {
    adminServer.once('error', fail);
    adminServer.listen(Number(adminUrl.port), '127.0.0.1', ok);
  });
  stage = 'starting HTTPS bridge';
  bridgeProcess = spawn(bridge!, ['-lan-listen', bind, '-lan-cert', lanAddress ? lanCert! : certFile!, '-lan-key', lanAddress ? lanKey! : keyFile!,
    '-origin', bridgeUrl.origin, '-lan-app', appDir!, '-lan-app-origin', adminUrl.origin,
    ...(hosted?.guestOrigin ? ['-lan-guest-origin', hosted.guestOrigin] : [])],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  // The bridge emits its host token on stdout. Use it in memory, never inherit or log that stream.
  const bridgeLines = createInterface({ input: bridgeProcess.stdout! });
  hostToken = await Promise.race([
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
  stage = 'checking HTTPS bridge certificate and listener';
  await new Promise<void>((ok, fail) => {
    // Validate HTTPS using the supplied local certificate and check the bridge is actually listening.
    const attempt = () => {
      const probe = bridgeRequest('/', { timeout: 1000 }, (response) => {
        response.resume();
        if (response.statusCode === 200) ok();
        else fail(new Error('LAN bridge did not serve the web app.'));
      });
      probe.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ECONNREFUSED' && bridgeProcess?.exitCode === null && Date.now() < deadline) setTimeout(attempt, 50);
        else fail(error);
      }).once('timeout', () => probe.destroy(new Error('LAN bridge HTTPS probe timed out.')));
      probe.end();
    };
    const deadline = Date.now() + 3000;
    attempt();
  });

  if (durable && durable.key === null) await mkdir(durable.directory, { mode: 0o700 });
  stage = packaged ? 'launching sandboxed Chromium' : 'launching headless Chromium';
  const browserOptions = {
    // The dedicated unattended sender may need the Web Audio fallback sink.
    ...(process.platform === 'win32' && { channel: 'chrome' }), headless: true,
    ...(fullChromium && { channel: 'chromium' }),
    ...(packaged && { chromiumSandbox: true }),
    args: [`--ignore-certificate-errors-spki-list=${fingerprint}`, '--disable-background-networking',
      ...(numericIce ? ['--disable-features=WebRtcHideLocalIpsWithMdns'] : []),
      ...(clearPcm ? ['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling'] : [])],
  };
  if (acceptance) {
    browser = await chromium.launch(browserOptions);
    hostBrowser = await browser.newContext({ acceptDownloads: false });
  } else {
    hostBrowser = await chromium.launchPersistentContext(resolve(profile!), {
      ...browserOptions, ...(packaged && { acceptDownloads: false, serviceWorkers: 'block' as const }),
    });
  }
  await hostBrowser.route('**/*', (route) => {
    const origin = new URL(route.request().url()).origin;
    return origin === adminUrl.origin || (!lanAddress && origin === bridgeUrl.origin) ? route.continue() : route.abort();
  });
  const page = packaged ? await hostBrowser.newPage() : (hostBrowser.pages()[0] ?? await hostBrowser.newPage());
  if (packaged) {
    await Promise.all(hostBrowser.pages().filter((other) => other !== page).map((other) => other.close()));
    hostBrowser.on('page', (other) => { void other.close().catch(() => undefined); });
  }
  stage = 'loading signed LAN mailbox host';
  await page.goto(adminUrl.origin);
  await page.waitForFunction(() => Boolean(window.startHeadlessLan));
  if (durable && durable.key === null) {
    stage = 'initializing durable receiver identity';
    durable.key = await page.evaluate((origin) => window.prepareHeadlessLan(origin), bridgeUrl.origin);
    const bindingFile = await open(durable.path, 'wx', 0o600);
    try {
      await bindingFile.writeFile(JSON.stringify({ ...durable.origins, key: durable.key }));
      await bindingFile.sync();
    } finally { await bindingFile.close(); }
  } else if (durable) stage = 'checking durable receiver identity and grants';
  if (hosted) {
    stage = 'checking hosted receiver identity';
    await page.evaluate(({ endpoint, key }) => window.checkHeadlessProfile(endpoint, key),
      { endpoint: bridgeUrl.origin, key: hosted.hostKey });
    const { openHostedMailbox } = await import('./hosted-mailbox');
    const adapter = await openHostedMailbox(hosted.service, hosted.hostKey).catch(() => undefined);
    if (!adapter) console.error('Hosted mailbox unavailable; check the private credential and restart to retry.');
    const control = adapter && hostedControl(adapter, hostedLifetime.signal);
    await page.exposeBinding('headlessHostedCall', ({ page: source, frame }, call: unknown) =>
      fromAdminPage(page, source, frame, adminUrl.href, () => control?.(call) ?? { ok: false }));
  }
  await page.evaluate(async ({ endpoint, token, clearPcm, acceptance, mailbox, hostKey, hosted }) => {
    window.headlessLan = await window.startHeadlessLan(endpoint, token, 'Headless receiver', clearPcm, acceptance, mailbox, hostKey, hosted);
  }, { endpoint: endpoint!, token: hostToken!, clearPcm, acceptance, mailbox: lanAddress ? adminUrl.origin : bridgeUrl.origin,
    hostKey: durable?.key ?? undefined, hosted: hosted?.page });
  stage = 'checking signed LAN mailbox readiness';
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
    const liveAcceptance = acceptance?.source === 'rtl-sdr';
    if (liveAcceptance) args.push('--terminal-outcome');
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
        if (observed?.observe(frame) === false) return;
        if (frame.type === 'receiver-terminal') throw new Error('Unexpected final receiver outcome.');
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
      const ended = await page.evaluate(() => window.headlessLan.receiverEnded()).then(() => true, () => false);
      const deadlineReaped = observed?.finish(child.exitCode, stopRequested || stopping, ended && !rejected);
      if (!stopping) await acknowledge(action, observed ? { ok: !rejected && (!liveAcceptance || deadlineReaped === true), receiver: observed.snapshot() }
        : { ok: child.exitCode === 0 && !rejected });
    })().catch(() => {
      exitCode = 1;
      stopping = true;
    }).finally(() => { decoder = undefined; });
  }

  if (packaged) {
    const pending = join(state, 'ready.pending');
    await writeFile(pending, JSON.stringify({ action, run }), { flag: 'wx', mode: 0o600 });
    await rename(pending, join(state, 'ready'));
  } else await writeFile(join(state, 'ready'), action, { flag: 'wx', mode: 0o600 });
  stage = 'serving local commands';
  while (!stopping) {
    if (await take('stop')) break;
    for (const command of acceptance ? ['issue-audio'] as const : packaged ? issueCommands : ['issue', 'issue-audio'] as const) {
      if (!await take(command)) continue;
      const invite = await page.evaluate(({ listen, dual }) => window.headlessLan.issue(listen, dual),
        { listen: command.endsWith('-audio'), dual: command.startsWith('issue-dual') });
      if (!invite) {
        if (packaged) {
          await acknowledge(command, false);
          continue;
        }
        throw new Error('An active invite or audio configuration prevents issuing this invite.');
      }
      issued = true;
      await writeFile(pendingInvite, invite, { flag: 'wx', mode: 0o600 });
      await rename(pendingInvite, inviteFile);
      await acknowledge(command);
    }
    if (await take('revoke')) {
      await page.evaluate(() => window.headlessLan.revoke());
      await unlink(inviteFile).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
      issued = false;
      await acknowledge('revoke');
    }
    if (await take('counts')) await acknowledge('counts', await page.evaluate(() => window.headlessLan.counts()));
    if (packaged && await take('routes')) await acknowledge('routes', await page.evaluate(() => window.headlessLan.routes()));
    if (acceptance && await take('receiver-counts')) await acknowledge('receiver-counts', receiver?.snapshot() ?? null);
    if ((!packaged || !decoder) && await take(action)) {
      if (acceptance && (!issued || (await page.evaluate(() => window.headlessLan.counts())).connected !== 1)) {
        throw new Error('Pair the clear audio listener before starting reception.');
      }
      startReceiver();
    }
    if (bridgeProcess.exitCode !== null || page.isClosed()) throw new Error('LAN bridge or host transport stopped.');
    await sleep(100);
  }
  stopping = true;
  if (decoder) await terminateReceiver?.();
  if (!packaged && issued) await page.evaluate(() => window.headlessLan.revoke());
  await page.evaluate(() => window.headlessLan.close());
} catch {
  // Do not let Playwright or an SDP error put private launch arguments or invites in a log.
  let hint = 'Check the bridge, certificate, app build and command directory.';
  if (stage === 'launching sandboxed Chromium') {
    hint = 'Packaged hosts require a working Chromium sandbox. Check the browser installation and sandbox support for the host account.';
    if (fullChromium) hint += ' Install the full pinned browser with the bundled Playwright CLI: install chromium --no-shell.';
  }
  console.error(`Local LAN host stopped at: ${stage}. ${hint}`);
  exitCode = 1;
} finally {
  stopping = true;
  hostedLifetime.abort();
  if (decoder) await terminateReceiver?.();
  await Promise.race([decoderDone?.catch(() => undefined), sleep(2000, undefined, { ref: false })]);
  await hostBrowser?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  await stopProcess(bridgeProcess);
  adminServer.close();
  adminServer.closeAllConnections();
  if (packaged) await unlink(join(state, 'ready')).catch(() => undefined);
  await unlink(pendingInvite).catch(() => undefined);
  await unlink(inviteFile).catch(() => undefined);
  process.exitCode = exitCode;
}
