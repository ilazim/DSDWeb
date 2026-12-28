// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const fixture = process.env.DSDWEB_HOSTED_BROWSER_PACKAGE;
const endpoint = 'https://127.0.0.1:18932';
const admin = 'https://127.0.0.1:18933';
const projectOrigin = 'https://isolated-mailbox.example';
const receiverId = '9c898756-720f-43c6-a4ad-24136e7e6e1c';
const run = promisify(execFile);

async function waitFor(check, ms = 18_000) {
  const until = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (Date.now() < until);
  throw new Error('A scoped condition did not complete.');
}

test('packaged host uses a mocked mailbox over real WebRTC, with durable rollback and revocation', { skip: !fixture, timeout: 120_000 }, async () => {
  const { chromium } = await import('@playwright/test');
  const packagePath = resolve(fixture);
  const cert = join(packagePath, 'test.pem');
  const key = join(packagePath, 'test.key');
  const pin = createHash('sha256').update(new X509Certificate(await readFile(cert)).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const temp = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-hosted-browser-'));
  const state = join(temp, 'state');
  const config = join(temp, 'host.json');
  const launcher = join(packagePath, 'receiver-host.mjs');
  const invitation = join(state, 'invite.key');
  const mockFile = join(temp, 'mailbox.json');
  const mockCalls = join(temp, 'mailbox-calls');
  let child;
  let browser;
  let stage = 'provision LAN profile';
  let failedAt;
  const command = async (name) => (await run(process.execPath, [launcher, name, state], { windowsHide: true, timeout: 23_000 })).stdout.trim();
  const counts = async () => JSON.parse(await command('counts'));
  const mock = (value) => writeFile(mockFile, JSON.stringify(value));
  const calls = async () => (await readFile(mockCalls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const start = async (hosted) => {
    await writeFile(config, JSON.stringify({ receiverConfig: 'replay.conf', state: 'state', action: 'replay', admin, endpoint,
      adminCertificate: cert, adminKey: key, hosted }), { mode: 0o600 });
    child = spawn(process.execPath, [launcher, 'serve', config], { windowsHide: true,
      env: { ...process.env, DSDWEB_TEST_MOCK_MAILBOX: mockFile, DSDWEB_TEST_MOCK_CALLS: mockCalls }, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (data) => { failedAt ??= /Local LAN host stopped at: ([a-zA-Z ]+)\./.exec(String(data))?.[1]; });
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('Host exited before readiness.');
      return access(join(state, 'ready')).then(() => true, () => false);
    });
  };
  const stop = async () => {
    const exit = once(child, 'exit');
    await command('stop');
    assert.equal((await exit)[0], 0);
    await assert.rejects(access(invitation), { code: 'ENOENT' });
  };
  const connect = async (page, text, digest) => {
    const attempt = randomUUID();
    const offer = await page.evaluate(({ text, attempt }) => window.hostedTestGuest.offer(text, attempt), { text, attempt });
    await mock({ offer: { id: attempt, invite_digest: digest, offer, relay: false } });
    const answer = await waitFor(async () => (await calls()).find((call) => call.operation === 'finish' && call.attempt === attempt)?.answer);
    await page.evaluate(({ text, answer }) => window.hostedTestGuest.connect(text, answer), { text, answer });
    await waitFor(async () => (await counts()).connected === 1);
  };
  try {
    await mkdir(state, { mode: 0o700 });
    await writeFile(join(temp, 'owner'), '', { mode: 0o600 });
    await writeFile(mockCalls, '');
    const decoder = process.platform === 'win32' ? 'dsd-neo.exe' : 'dsd-neo';
    await writeFile(join(temp, 'replay.conf'), [`decoder=${join(packagePath, 'bin', decoder)}`, 'source=iq',
      `input=${join(packagePath, 'fixtures', 'dmr_voice_synth.iq.json')}`, 'mode=dmr', 'timeout_seconds=15', ''].join('\n'));
    await start();
    assert.deepEqual(JSON.parse(await command('routes')), { lan: true, hosted: false });
    await command('issue');
    await command('revoke');
    await stop();
    const { key: hostKey } = JSON.parse(await readFile(join(state, 'host-profile.json'), 'utf8'));
    const hosted = { projectOrigin, receiverId, hostKey, ownerCredentialFile: 'owner', publishableKey: 'sb_publishable_synthetic', stunUrls: [] };

    stage = 'failed mailbox identity preserves LAN';
    await mock({ bindingWrong: true });
    await start(hosted);
    await assert.rejects(command('issue-dual'));
    await assert.rejects(access(invitation), { code: 'ENOENT' });
    await command('issue');
    await command('revoke');
    await stop();

    stage = 'uncertain publication and restart reconciliation';
    await mock({ publishUncertain: true, revokeUnavailable: true });
    await start(hosted);
    await waitFor(async () => JSON.parse(await command('routes')).hosted);
    await assert.rejects(command('issue-dual'));
    assert.deepEqual(await counts(), { connected: 0, members: 0, invites: 0 });
    await assert.rejects(access(invitation), { code: 'ENOENT' });
    const uncertain = (await calls()).find((call) => call.operation === 'publish').digest;
    await stop();
    await mock({});
    await start(hosted);
    await waitFor(async () => (await calls()).some((call) => call.operation === 'revoke' && call.digest === uncertain && call.ok));
    await waitFor(async () => JSON.parse(await command('routes')).hosted);

    stage = 'signed hosted WebRTC and synthetic replay';
    await command('issue-dual');
    const text = await readFile(invitation, 'utf8');
    const digest = (await calls()).filter((call) => call.operation === 'publish').at(-1).digest;
    browser = await chromium.launch({ ...(process.platform === 'win32' && { channel: 'chrome' }), headless: true,
      args: [`--ignore-certificate-errors-spki-list=${pin}`, '--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(endpoint);
    await page.addScriptTag({ path: join(packagePath, 'hosted-browser-probe.js') });
    await connect(page, text, digest);
    const replay = command('replay');
    void replay.catch(() => undefined);
    await waitFor(() => page.evaluate(() => window.hostedTestGuest.health().includes(true)));
    await replay;
    await waitFor(() => page.evaluate(() => window.hostedTestGuest.health().at(-1) === false));

    stage = 'hosted same-grant reconnect after a clean restart';
    await stop();
    await mock({});
    await start(hosted);
    await waitFor(async () => JSON.parse(await command('routes')).hosted);
    assert.deepEqual(await counts(), { connected: 0, members: 1, invites: 1 });
    await assert.rejects(access(invitation), { code: 'ENOENT' });
    await connect(page, text, digest);
    assert.deepEqual(await counts(), { connected: 1, members: 1, invites: 1 });
    assert.equal((await calls()).filter((call) => call.operation === 'publish').length, 2);

    stage = 'local revoke survives remote outage and restart';
    await mock({ revokeUnavailable: true });
    await command('revoke');
    await waitFor(() => page.evaluate(() => window.hostedTestGuest.revoked()));
    assert.deepEqual(await counts(), { connected: 0, members: 0, invites: 0 });
    await stop();
    await mock({});
    await start(hosted);
    await waitFor(async () => (await calls()).some((call) => call.operation === 'revoke' && call.digest === digest && call.ok));
    stage = 'restarted host refuses a retired grant';
    const attempt = randomUUID();
    const offer = await page.evaluate(({ text, attempt }) => window.hostedTestGuest.offer(text, attempt), { text, attempt });
    await mock({ offer: { id: attempt, invite_digest: digest, offer, relay: false } });
    await waitFor(async () => (await calls()).some((call) => call.operation === 'finish' && call.attempt === attempt && call.answer === null));
    assert.deepEqual(await counts(), { connected: 0, members: 0, invites: 0 });
    await stop();
    console.log('Mocked hosted identity, LAN fallback, durable publication rollback, signed WebRTC replay, same-grant restart, and retired grant refusal passed.');
  } catch {
    throw new Error(`Hosted browser acceptance failed at ${stage}${failedAt ? ` (${failedAt})` : ''}.`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (child && child.exitCode === null && child.signalCode === null) {
      await command('stop').catch(() => undefined);
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 6000);
    }
    await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
