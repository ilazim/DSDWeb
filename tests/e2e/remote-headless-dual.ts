// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:https';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { localHeadlessRpc } from './remote-headless-rpc';
import { observeHeadlessGuest } from './remote-headless-observe';

const fixture = process.env.DSDWEB_HEADLESS_DUAL_PACKAGE;
const guest = 'https://127.0.0.1:18942';
const endpoint = 'https://receiver.test:18943';
const admin = 'https://127.0.0.1:18944';
const projectOrigin = 'https://127.0.0.1:18945';
const publishable = 'sb_publishable_headless_local_test';
const offerPath = `${endpoint}/lan-pair/offer`;
const run = promisify(execFile);

function localHttps(origin: string, path: string, ca: Buffer, method = 'GET', headers?: Record<string, string>) {
  return new Promise<{ status: number; allow?: string }>((resolve, reject) => {
    const req = request(new URL(path, origin), { ca, method, headers, timeout: 2000, family: 4,
      lookup: (_hostname, _options, callback) => callback(null, '127.0.0.1', 4) }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, allow: res.headers['access-control-allow-origin'] });
    });
    req.once('timeout', () => req.destroy(new Error('Scoped TLS request timed out.')));
    req.once('error', reject);
    req.end();
  });
}

async function waitFor<T>(check: () => Promise<T>, timeout = 16_000): Promise<NonNullable<T>> {
  const until = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (Date.now() < until);
  throw new Error('A scoped test condition did not complete.');
}

test('unchanged guest plays clear DMR over LAN and hosted direct with one durable grant', { skip: !fixture, timeout: 210_000 }, async () => {
  const packagePath = resolve(fixture!);
  const work = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? packagePath, 'dsdweb-headless-dual-'));
  const cfgFile = join(work, 'host.json');
  const state = join(work, 'state');
  const keyFile = join(work, 'owner');
  const inviteFile = join(state, 'invite.key');
  const hostEntry = join(packagePath, 'receiver-host.mjs');
  const cert = join(packagePath, 'cert.pem'), key = join(packagePath, 'key.pem');
  const certData = await readFile(cert);
  const pin = createHash('sha256').update(new X509Certificate(certData).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const owner = randomBytes(32).toString('base64url');
  let backend: Awaited<ReturnType<typeof localHeadlessRpc>> | undefined;
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  let stage = 'isolated SQL, certificate and LAN profile';
  let hostStage: string | undefined;
  let leaked = false;
  let suppressLan = false;
  let failedLan = 0;
  let acceptedLan = 0;
  let deniedLan = 0;
  let replayDone: Promise<unknown> | undefined;
  const host = async (verb: string) => (await run(process.execPath, [hostEntry, verb, state], { windowsHide: true, timeout: 24_000 })).stdout.trim();
  const counts = async () => JSON.parse(await host('counts'));
  const start = async (hosted?: object) => {
    await writeFile(cfgFile, JSON.stringify({ receiverConfig: 'replay.conf', state: 'state', action: 'replay', clearAudio: true,
      endpoint, bind: '127.0.0.1', certificate: cert, key, ca: cert, admin, adminCertificate: cert, adminKey: key, hosted }), { mode: 0o600 });
    child = spawn(process.execPath, [hostEntry, 'serve', cfgFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert } });
    hostStage = undefined;
    child.stderr?.on('data', (data) => { hostStage ??= /Local LAN host stopped at: ([a-zA-Z ]+)\./.exec(String(data))?.[1]; });
    await waitFor(() => {
      if (child?.exitCode !== null) throw new Error('The host did not become ready.');
      return access(join(state, 'ready')).then(() => true, () => false);
    }, 26_000);
  };
  const stop = async () => {
    const exited = once(child!, 'exit');
    await host('stop');
    assert.equal((await exited)[0], 0);
    await assert.rejects(access(inviteFile), { code: 'ENOENT' });
  };
  const stopOnFailure = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { await host('stop'); } catch {
      // The launcher watches this marker even before the CLI mailbox is ready.
      await writeFile(join(state, 'stop.request'), '', { mode: 0o600 });
    }
    await waitFor(async () => child!.exitCode !== null || child!.signalCode !== null, 12_000);
  };
  const contextFor = async () => {
    const context = await browser!.newContext({ serviceWorkers: 'block' });
    await context.addInitScript(observeHeadlessGuest);
    context.on('request', (request) => {
      leaked ||= (request.postData() ?? '').includes(owner) || JSON.stringify(request.headers()).includes(owner);
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.href === offerPath && route.request().method() === 'POST' && suppressLan) { failedLan++; return route.abort('failed'); }
      return [guest, endpoint, projectOrigin].includes(url.origin) ? route.continue() : route.abort('blockedbyclient');
    });
    context.on('response', (response) => {
      if (response.url() !== offerPath || response.request().method() !== 'POST') return;
      acceptedLan += Number(response.status() === 200 && response.headers()['access-control-allow-origin'] === guest);
      deniedLan += Number(response.status() === 403 && response.headers()['access-control-allow-origin'] === guest);
    });
    return context;
  };
  const navigate = (page: Page, invite?: string) => page.goto(`${guest}/?remote=1${invite ? `#join=${invite}` : ''}`, { timeout: 15_000 });
  const joined = (page: Page) => page.getByLabel('Connection', { exact: true }).getByText('Headless clear audio', { exact: true }).waitFor({ timeout: 27_000 });
  const denied = (page: Page) => page.getByRole('alert').getByText(/receiver refused this invite or device/i).waitFor({ timeout: 22_000 });
  const saved = (page: Page) => page.evaluate(() => localStorage.getItem('dsdweb.remote.reconnect'));
  const listenPage = (page: Page) => page.getByRole('tab', { name: 'Listen', exact: true }).click();
  const disconnect = async (page: Page) => {
    await listenPage(page);
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  };
  const playback = async (page: Page, route: string) => {
    await listenPage(page);
    await page.getByRole('button', { name: 'Enable audio', exact: true }).click({ timeout: 3500 }).catch(() => undefined);
    const metrics = () => page.evaluate(() => window.headlessGuest.metrics());
    await waitFor(async () => (await metrics()).track);
    await page.evaluate(() => window.headlessGuest.reset());
    const before = await metrics();
    const replay = host('replay');
    replayDone = replay.catch(() => undefined);
    const played = await waitFor(async () => {
      const after = await metrics();
      return after.packets > before.packets && after.samples > before.samples && after.rms > 0.002 && after.local && after.remote ? after : null;
    });
    await replay;
    assert(['host', 'srflx', 'prflx'].includes(played.local!));
    assert(['host', 'srflx', 'prflx'].includes(played.remote!));
    assert.equal(played.protocol, 'udp');
    console.log(`${route}: ${played.packets - before.packets} additional Opus packets, ${played.samples - before.samples} decoded samples emitted by the jitter buffer, peak RMS ${played.rms.toFixed(5)}, ICE ${played.local}/${played.remote} ${played.protocol}.`);
  };
  const refusalCount = (route: 'lan' | 'hosted-claim' | 'hosted-open') => {
    if (route === 'lan') return deniedLan;
    const { deniedOpen, deniedAnswer } = backend!.totals();
    return route === 'hosted-open' ? deniedOpen : deniedAnswer;
  };
  const refused = async (context: BrowserContext, text: string, route: 'lan' | 'hosted-claim' | 'hosted-open') => {
    const page = await context.newPage();
    suppressLan = route !== 'lan';
    const marker = refusalCount(route);
    await navigate(page, text);
    await denied(page);
    assert(refusalCount(route) > marker);
    await page.close();
  };

  try {
    await mkdir(state, { mode: 0o700 });
    await writeFile(keyFile, owner, { mode: 0o600, flag: 'wx' });
    if (process.platform === 'win32') {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference='Stop'; $p=$env:DSDWEB_TEST_OWNER_PATH; $a=Get-Acl -LiteralPath $p;
        $a.SetAccessRuleProtection($true,$false); $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User;
        $a.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow')); Set-Acl -LiteralPath $p -AclObject $a`],
      { windowsHide: true, timeout: 6000, env: { ...process.env, DSDWEB_TEST_OWNER_PATH: keyFile } });
    }
    const exe = process.platform === 'win32' ? '.exe' : '';
    await writeFile(join(work, 'replay.conf'), [`decoder=${join(packagePath, 'bin', `dsd-neo${exe}`)}`, 'source=iq',
      `input=${join(packagePath, 'fixtures', 'dmr_voice_synth.iq.json')}`, 'mode=dmr', 'timeout_seconds=15', ''].join('\n'));
    backend = await localHeadlessRpc({ cert: certData, key: await readFile(key) }, 18945, guest, publishable, owner);
    await start();
    await stop();
    const { key: hostKey } = JSON.parse(await readFile(join(state, 'host-profile.json'), 'utf8'));
    const { id: receiverId } = await backend.register(hostKey);
    const hosted = { projectOrigin, receiverId, hostKey, publishableKey: publishable, ownerCredentialFile: keyFile, guestOrigin: guest, stunUrls: [] };

    stage = 'actual adapter and uncertain publish cleanup on real SQL';
    await start(hosted);
    await waitFor(async () => JSON.parse(await host('routes')).hosted);
    backend.loseNextPublish();
    await assert.rejects(host('issue-dual-audio'));
    await assert.rejects(access(inviteFile), { code: 'ENOENT' });
    assert.deepEqual(await counts(), { connected: 0, members: 0, invites: 0 });
    await waitFor(async () => backend!.totals().revoked === 1 && JSON.parse(await host('routes')).hosted);
    await host('issue-dual-audio');
    const invite = await readFile(inviteFile, 'utf8');
    assert(invite.startsWith('dsdweb-invite2.'));
    assert(!invite.includes(owner));

    stage = 'launch unchanged guest Chromium';
    browser = await chromium.launch({ channel: process.platform === 'win32' ? 'chrome' : undefined, headless: true,
      args: [`--ignore-certificate-errors-spki-list=${pin}`, '--disable-background-networking',
        '--host-resolver-rules=MAP receiver.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
    const savedContext = await contextFor();
    const page = await savedContext.newPage();
    stage = 'navigate to unchanged guest app';
    await navigate(page, invite);
    stage = 'unchanged guest joins over cross-origin LAN';
    await joined(page);
    stage = 'LAN offer and saved device assertions';
    assert.equal(acceptedLan, 1);
    assert.equal(backend.calls('remote_receiver_open_attempt'), 0);
    const target = await saved(page);
    assert(/^receiver:[a-f0-9]{64}$/.test(target ?? ''));
    stage = 'guest origin cannot access host mailbox or owner file';
    const boundary = await page.evaluate(async ({ endpoint, admin }) => {
      // Cross-origin denial must not be readable by the guest. Use the exact
      // eligible guest origin to exercise the same browser CORS path as pairing.
      const forbidden = await fetch(`${endpoint}/lan-pair/offers`, { method: 'POST' }).then(() => false, () => true);
      const bindingAbsent = typeof (window as Window & { headlessHostedCall?: unknown }).headlessHostedCall === 'undefined';
      return { forbidden, bindingAbsent, adminIsSeparate: location.origin !== admin };
    }, { endpoint, admin });
    assert.deepEqual(boundary, { forbidden: true, bindingAbsent: true, adminIsSeparate: true });
    const hostOffer = await localHttps(endpoint, '/lan-pair/offers', certData, 'POST', { Origin: guest });
    assert(hostOffer.status === 403 && !hostOffer.allow);
    const otherOrigin = await localHttps(endpoint, '/lan-pair/offer', certData, 'POST', { Origin: 'https://unlisted.test' });
    assert(otherOrigin.status === 403 && !otherOrigin.allow);
    for (const origin of [endpoint, admin]) assert.equal((await localHttps(origin, '/owner', certData)).status, 404);
    stage = 'initial LAN decoded Opus and player energy';
    await playback(page, 'LAN');

    stage = 'clean restart and LAN-only signaling failure to hosted direct';
    await disconnect(page);
    await stop();
    await start(hosted);
    await waitFor(async () => JSON.parse(await host('routes')).hosted);
    assert.deepEqual(await counts(), { connected: 0, members: 1, invites: 1 });
    await assert.rejects(access(inviteFile), { code: 'ENOENT' });
    assert.equal(backend.calls('remote_receiver_publish'), 2);
    suppressLan = true;
    const reconnect = page.getByRole('button', { name: 'Reconnect to Headless receiver', exact: true });
    await reconnect.click();
    await joined(page);
    assert(failedLan > 0 && backend.calls('remote_receiver_finish') > 0);
    assert.equal(await saved(page), target);
    assert.deepEqual(await counts(), { connected: 1, members: 1, invites: 1 });
    await playback(page, 'Hosted direct');
    stage = 'one-use grant refuses a fresh device on both routes after restart';
    for (const route of ['lan', 'hosted-claim'] as const) {
      const stranger = await contextFor();
      await refused(stranger, invite, route);
      await stranger.close();
    }
    assert.deepEqual(await counts(), { connected: 1, members: 1, invites: 1 });

    stage = 'local revoke closes the active hosted peer while remote revocation is unavailable';
    backend.setRevokesUnavailable(true);
    await host('revoke');
    await waitFor(async () => !(await page.evaluate(() => window.headlessGuest.metrics())).connected);
    await waitFor(async () => backend!.totals().revokeFailures > 0);
    assert.deepEqual(await counts(), { connected: 0, members: 0, invites: 0 });
    assert.equal(backend.totals().revoked, 1);

    stage = 'drain durable revoke after restart; refuse saved and fresh devices on both routes';
    await stop();
    backend.setRevokesUnavailable(false);
    await start(hosted);
    await waitFor(async () => backend!.totals().revoked === 2 && JSON.parse(await host('routes')).hosted);
    for (const route of ['lan', 'hosted-open'] as const) {
      suppressLan = route !== 'lan';
      await navigate(page);
      const marker = refusalCount(route);
      await reconnect.click();
      await denied(page);
      assert(refusalCount(route) > marker);
      const fresh = await contextFor();
      await refused(fresh, invite, route);
      await fresh.close();
    }
    assert.deepEqual(await counts(), { connected: 0, members: 0, invites: 0 });
    const { leak, relay, deniedOpen, deniedAnswer, published, revoked } = backend.totals();
    assert.deepEqual({ leak, relay, deniedOpen, deniedAnswer, published, revoked },
      { leak: false, relay: false, deniedOpen: 2, deniedAnswer: 1, published: 2, revoked: 2 });
    assert.equal(backend.calls('remote_receiver_publish'), 2);
    assert.equal(leaked, false);
    await stop();
    console.log('Uncertain publish rolled back; the same saved grant fell back after restart; both routes enforced one use. Active local revoke survived a mailbox outage and restarted cleanly; both routes refused saved and new devices. No relay request or owner credential in guest traffic.');
  } catch (error) {
    const kind = error instanceof Error ? error.name : 'unknown';
    throw new Error(`Dual-route acceptance failed at ${stage} (${kind}${hostStage ? `; ${hostStage}` : ''}; LAN accepted=${acceptedLan}, denied=${deniedLan}, suppressed=${failedLan}; hosted open=${backend?.calls('remote_receiver_open_attempt') ?? 0}).`);
  } finally {
    try {
      await browser?.close().catch(() => undefined);
      await stopOnFailure();
    } finally {
      await replayDone;
      await backend?.close();
      await rm(work, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
});
