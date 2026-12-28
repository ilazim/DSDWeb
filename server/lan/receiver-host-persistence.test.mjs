// SPDX-License-Identifier: GPL-3.0-or-later
// Run against a newly assembled package: node --test server/lan/receiver-host-persistence.test.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';

const packagePath = process.env.DSDWEB_PERSISTENCE_PACKAGE;
const bridgePort = process.env.DSDWEB_PERSISTENCE_BRIDGE_PORT ?? '18912';
const adminPort = process.env.DSDWEB_PERSISTENCE_ADMIN_PORT ?? '18913';
const endpoint = `https://127.0.0.1:${bridgePort}`;
const admin = `https://127.0.0.1:${adminPort}`;
const cert = process.env.DSDWEB_PERSISTENCE_CERT;
const key = process.env.DSDWEB_PERSISTENCE_KEY;
const run = promisify(execFile);
const active = (child) => child.exitCode === null && child.signalCode === null;

async function waitFor(check, alive = () => true, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && alive()) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('Timed out or the process exited.');
}

function watchPlayback() {
  const peers = [];
  const analysers = [];
  let rms = 0;
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config) { super(config); peers.push(this); }
  };
  window.AudioContext = class extends AudioContext {
    createAnalyser() {
      const analyser = super.createAnalyser();
      analysers.push(analyser);
      return analyser;
    }
  };
  setInterval(() => {
    for (const analyser of analysers) {
      if (analyser.context.state !== 'running') continue;
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      rms = Math.max(rms, Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length));
    }
  }, 20);
  window.playback = async () => {
    let packets = 0;
    let tracks = 0;
    for (const peer of peers) {
      if (peer.connectionState !== 'connected') continue;
      tracks += peer.getReceivers().filter((rx) => rx.track.kind === 'audio').length;
      const stats = await peer.getStats();
      for (const row of stats.values()) {
        if (row.type === 'inbound-rtp' && row.kind === 'audio'
          && stats.get(row.codecId)?.mimeType?.toLowerCase() === 'audio/opus') packets += row.packetsReceived;
      }
    }
    return { rms, packets, tracks };
  };
}

test('packaged LAN grants and identity survive restart without reviving revoked access', {
  skip: !packagePath && 'Set DSDWEB_PERSISTENCE_PACKAGE and a disposable loopback TLS certificate/key to run the browser acceptance.',
  timeout: 210_000,
}, async () => {
  assert(cert && key, 'Set DSDWEB_PERSISTENCE_CERT and DSDWEB_PERSISTENCE_KEY.');
  for (const name of ['DEBUG', 'DEBUG_FILE', 'NODE_DEBUG', 'PWDEBUG', 'SSLKEYLOGFILE']) delete process.env[name];
  const { chromium } = await import('@playwright/test');
  const certBytes = await readFile(cert);
  const pin = createHash('sha256').update(new X509Certificate(certBytes).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const host = resolve(packagePath, 'receiver-host.mjs');
  const platform = process.platform === 'win32' ? 'windows' : 'linux';
  const template = JSON.parse(await readFile(new URL(`./service/${platform}/host.json.example`, import.meta.url), 'utf8'));
  assert.equal(template.state, platform === 'windows' ? 'state' : '/var/lib/dsdweb-receiver');
  assert.equal(template.clearAudio, false);
  assert.equal(template.action, 'replay');
  assert.equal(new URL(template.admin).hostname, '127.0.0.1');
  assert.equal(new URL(template.endpoint).hostname, '127.0.0.1');
  const temp = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-persistent-'));
  const state = join(temp, 'state');
  const config = join(temp, 'host.json');
  const inviteFile = join(state, 'invite.key');
  const extension = process.platform === 'win32' ? '.exe' : '';
  let child;
  let ended;
  let startupStage;
  let browser;
  let stage = 'prepare scratch';
  const command = async (verb) => (await run(process.execPath, [host, verb, state], { windowsHide: true, timeout: 22_000 })).stdout.trim();
  const counts = async (expected) => { assert.deepEqual(JSON.parse(await command('counts')), expected); };
  const ready = join(state, 'ready');
  const readReady = () => readFile(ready, 'utf8').catch((error) => { if (error.code !== 'ENOENT') throw error; });
  const serve = async (options = {}, shouldStart = true) => {
    await writeFile(config, JSON.stringify({ ...template, state: 'state', clearAudio: true,
      admin, endpoint, adminCertificate: resolve(cert), adminKey: resolve(key), ...options }), { mode: 0o600 });
    const previousReady = await readReady();
    startupStage = undefined;
    child = spawn(process.execPath, [host, 'serve', config], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (data) => {
      // Match only the runner's fixed, sanitized stage marker.
      startupStage ??= /Local LAN host stopped at: ([a-zA-Z ]+)\./.exec(String(data))?.[1];
    });
    ended = once(child, 'exit');
    void ended.catch(() => undefined);
    if (shouldStart) await waitFor(async () => {
      const marker = await readReady();
      return marker !== undefined && marker !== previousReady && JSON.parse(marker).action === 'replay';
    }, () => active(child), 27_000);
    else {
      await waitFor(() => !active(child), undefined, 8_000);
      assert.equal((await ended)[0], 1);
      await assert.rejects(access(ready), { code: 'ENOENT' });
    }
  };
  const stop = async () => {
    await command('stop');
    await waitFor(() => !active(child), undefined, 4_000);
    assert.equal((await ended)[0], 0);
    await assert.rejects(access(inviteFile), { code: 'ENOENT' });
  };
  const newClient = async () => {
    const context = await browser.newContext();
    await context.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort());
    await context.addInitScript(watchPlayback);
    return context.newPage();
  };
  const joined = (page, role = 'Headless clear audio') => page.getByLabel('Connection', { exact: true }).getByText(role, { exact: true }).waitFor({ timeout: 22_000 });
  const denied = (page) => page.getByRole('alert').getByText('The receiver refused this invite or device.').waitFor({ timeout: 17_000 });
  const reconnectButton = (page) => page.getByRole('button', { name: 'Reconnect to Headless receiver' });
  const openRemote = async (page) => {
    await page.goto(endpoint);
    const tab = page.getByRole('tab', { name: 'Remote', exact: true });
    if (await tab.count()) await tab.click();
  };
  const reconnectSaved = async (page, result = joined) => {
    await openRemote(page);
    // Use the app's automatic retry or its saved-device button after the
    // service intentionally closes the old connection.
    const button = reconnectButton(page).and(page.locator('button:enabled'));
    const manual = await Promise.race([button.waitFor({ timeout: 20_000 }).then(() => true), result(page).then(() => false)]);
    if (manual && await button.isVisible()) await button.click();
    await result(page);
  };
  const joinInvite = async (page, invite) => {
    await page.goto(`${endpoint}/#join=${invite}`);
    await page.waitForFunction(() => !location.hash);
  };
  const playback = (page) => page.evaluate(() => window.playback());
  const saved = (page) => page.evaluate(async () => {
    const target = localStorage.getItem('dsdweb.remote.reconnect');
    const names = (await indexedDB.databases()).map(({ name }) => name);
    return /^receiver:[0-9a-f]{64}$/.test(target ?? '') && names.includes('dsdweb-remote-identity') ? target : null;
  });
  try {
    await mkdir(state, { mode: 0o700 });
    await writeFile(join(temp, 'replay.conf'), [
      `decoder=${resolve(packagePath, 'bin', 'dsd-neo' + extension)}`, 'source=iq',
      `input=${resolve(packagePath, 'fixtures', 'dmr_voice_synth.iq.json')}`, 'mode=dmr', 'timeout_seconds=15', '',
    ].join('\n'), { mode: 0o600 });
    browser = await chromium.launch({ ...(process.platform === 'win32' && { channel: 'chrome' }), headless: true,
      args: [`--ignore-certificate-errors-spki-list=${pin}`, '--disable-background-networking', '--disable-background-timer-throttling'] });
    const page = await newClient();
    if (process.platform !== 'win32') {
      stage = 'refuse a state directory accessible to another account';
      await chmod(state, 0o750);
      await serve({}, false);
      await chmod(state, 0o700);
    }
    stage = 'first use and clean stop';
    await serve();
    stage = 'issue the initial audio grant';
    await command('issue-audio');
    if (process.platform !== 'win32') {
      for (const name of ['chromium-profile', 'host-profile.json', 'invite.key']) {
        assert.equal((await stat(join(state, name))).mode & 0o077, 0, 'The service exposed a private state file.');
      }
    }
    const invite = await readFile(inviteFile, 'utf8');
    stage = 'browser redeems the initial audio grant';
    await joinInvite(page, invite);
    await joined(page);
    const membership = await saved(page);
    assert(Boolean(membership), 'Browser did not save membership.');
    await counts({ connected: 1, members: 1, invites: 1 });
    const { run: oldRun } = JSON.parse(await readReady());
    // Preserve the browser profile while keeping its automatic reconnect out of
    // the aggregate checks for an otherwise idle, newly started host.
    await page.goto('about:blank');
    stage = 'first clean host stop';
    await stop();

    stage = 'restart with prior scratch';
    for (const name of ['revoke.request', 'stop.request', 'replay.done', 'ready', `run-${oldRun}.revoke.request`]) {
      await writeFile(join(state, name), '', { mode: 0o600 });
    }
    await writeFile(join(state, 'unrelated'), 'keep me');
    await serve();
    stage = 'verify scoped prior scratch cleanup';
    assert.equal(await readFile(join(state, 'unrelated'), 'utf8'), 'keep me');
    await assert.rejects(access(join(state, `run-${oldRun}.revoke.request`)), { code: 'ENOENT' });
    await writeFile(join(state, `run-${oldRun}.revoke.request`), '', { mode: 0o600 });
    stage = 'persisted grant counts before reconnect';
    await counts({ connected: 0, members: 1, invites: 1 });
    await assert.rejects(command('issue-audio'));
    await assert.rejects(access(inviteFile), { code: 'ENOENT' });
    stage = 'stranger cannot redeem the used grant';
    const stranger = await newClient();
    await joinInvite(stranger, invite);
    await denied(stranger);
    await stranger.context().close();
    stage = 'saved browser reconnects to the same identity';
    await reconnectSaved(page);
    assert(Boolean(membership && (await saved(page)) === membership), 'Restart changed the saved receiver identity.');
    await counts({ connected: 1, members: 1, invites: 1 });

    stage = 'restored clear Opus playback';
    await page.getByRole('button', { name: 'Enable audio', exact: true }).click({ timeout: 1500 }).catch(() => undefined);
    await waitFor(async () => (await playback(page)).tracks === 1);
    const before = await playback(page);
    const replay = command('replay');
    void replay.catch(() => undefined);
    await waitFor(async () => {
      const stats = await playback(page);
      return stats.packets > before.packets && stats.rms > 0.002;
    });
    await replay;
    const played = await playback(page);
    console.log(`Restored grant played non-silent Opus; ${played.packets - before.packets} additional RTP packets, peak RMS ${played.rms.toFixed(4)}.`);
    await page.goto('about:blank');
    await stop();

    stage = 'same grant with clear audio off';
    await serve({ clearAudio: template.clearAudio });
    await reconnectSaved(page);
    await counts({ connected: 1, members: 1, invites: 1 });
    await command('replay');
    assert.deepEqual(await playback(page), { rms: 0, packets: 0, tracks: 0 });
    await command('revoke');
    await page.getByRole('alert').getByText('This device no longer has access.').waitFor({ timeout: 8000 });
    await counts({ connected: 0, members: 0, invites: 0 });
    await command('issue');
    const viewInvite = await readFile(inviteFile, 'utf8');
    await stop();

    stage = 'revoked saved browser refused after restart';
    await serve();
    // Keep the saved-device UI that observed revocation. The post-restart
    // attempt must be refused by the new bridge instance, not by page state.
    const savedRefusal = page.waitForResponse((response) => response.url() === `${endpoint}/lan-pair/offer`
      && response.status() === 403, { timeout: 20_000 });
    void savedRefusal.catch(() => undefined);
    await reconnectButton(page).click({ timeout: 10_000 });
    await savedRefusal;
    await denied(page);
    stage = 'retired key refused after restart with a new grant';
    const retired = await newClient();
    await joinInvite(retired, invite);
    await denied(retired);
    await retired.context().close();
    await counts({ connected: 0, members: 0, invites: 1 });

    stage = 'restored unused view-only grant with clear audio on';
    const viewer = await newClient();
    await joinInvite(viewer, viewInvite);
    await joined(viewer, 'Headless live view');
    await counts({ connected: 1, members: 1, invites: 1 });
    await command('replay');
    assert.deepEqual(await playback(viewer), { rms: 0, packets: 0, tracks: 0 });
    await viewer.context().close();
    await stop();

    stage = 'changed origin refuses to initialize';
    await serve({ endpoint: `https://127.0.0.1:${Number(bridgePort) + 20}` }, false);
    await serve({ admin: `https://127.0.0.1:${Number(adminPort) + 20}` }, false);
    stage = 'missing profile fails closed';
    await rm(join(state, 'chromium-profile'), { recursive: true });
    await serve({}, false);
    await assert.rejects(access(join(state, 'chromium-profile')), { code: 'ENOENT' });
    console.log('Persistent pairing, one-use limit, audio gating, durable revocation, and origin refusal passed.');
  } catch (error) {
    // A browser or subprocess exception can contain private URLs and arguments.
    const detail = startupStage ?? error.code ?? error.name;
    throw new Error(`Persistent LAN acceptance failed at: ${stage} (${detail}).`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (child && active(child)) {
      await command('stop').catch(() => undefined);
      await waitFor(() => !active(child), undefined, 5_000);
    }
    await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
