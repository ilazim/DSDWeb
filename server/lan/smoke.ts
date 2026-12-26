// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Page } from '@playwright/test';
import type {} from './probe';

const [endpoint, directory, fingerprint, probeFile, audioMode, replayMode] = process.argv.slice(2);
if (![endpoint, directory, fingerprint, probeFile].every(Boolean)) throw new Error('Missing smoke arguments.');
const stateDir = directory!;
let stage = 'starting smoke';

async function waitFor<T>(callback: () => Promise<T | undefined>, timeout = 15_000): Promise<T> {
  const until = Date.now() + timeout;
  do {
    const result = await callback();
    if (result !== undefined) return result;
    await sleep(100);
  } while (Date.now() < until);
  throw new Error('Timed out.');
}

async function issueCommand(name: string, wait = true) {
  await writeFile(join(stateDir, `${name}.request`), '', { flag: 'wx', mode: 0o600 });
  if (!wait) return;
  return commandResult(name);
}

async function commandResult(name: string) {
  const path = join(stateDir, `${name}.done`);
  const result = await waitFor(async () => {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  });
  await unlink(path);
  return result;
}

async function joined(page: Page, role = 'Headless live view') {
  await page.getByLabel('Connection', { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByLabel('Connection', { exact: true }).getByText(role, { exact: true }).waitFor({ timeout: 6000 });
}

function observeAudio() {
  // Observe the real browser's peer and built-in RTP stats. The app and its SDP are unmodified.
  const peers: RTCPeerConnection[] = [];
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) { super(config); peers.push(this); }
  };
  let packets = 0;
  let energy = 0;
  let opus = false;
  let rms = 0;
  let monitor = false;
  const analysers: AnalyserNode[] = [];
  window.AudioContext = class extends AudioContext {
    createAnalyser() {
      const node = super.createAnalyser();
      analysers.push(node);
      return node;
    }
  };
  // Sample the app's own analyser on its playout clock, including brief syllables between RTP polls.
  setInterval(() => {
    if (!monitor) return;
    for (const analyser of analysers) {
      if (analyser.context.state !== 'running') continue;
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      rms = Math.max(rms, Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length));
    }
  }, 20);
  Object.assign(window, { headlessStartAudioMonitor() { monitor = true; }, async headlessAudioStats() {
    for (const peer of peers) {
      if (peer.signalingState === 'closed') continue;
      const report = await peer.getStats().catch(() => undefined);
      if (!report) continue;
      for (const stat of report.values()) {
        if (stat.type !== 'inbound-rtp' || stat.kind !== 'audio') continue;
        packets = Math.max(packets, stat.packetsReceived ?? 0);
        energy = Math.max(energy, stat.totalAudioEnergy ?? 0);
        opus ||= report.get(stat.codecId)?.mimeType?.toLowerCase() === 'audio/opus';
      }
    }
    return { packets, energy, opus, rms, tracks: peers.flatMap((peer) => peer.getReceivers()).filter((rx) => rx.track.kind === 'audio').length,
      open: peers.some((peer) => peer.connectionState === 'connected') };
  } });
}

declare global { interface Window {
  headlessStartAudioMonitor(): void;
  headlessAudioStats(): Promise<{ packets: number; energy: number; opus: boolean; rms: number; tracks: number; open: boolean }>;
} }

const audioStats = (page: Page) => page.evaluate(() => window.headlessAudioStats());

async function savedMembership(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const target = localStorage.getItem('dsdweb.remote.reconnect');
    const names = (await indexedDB.databases()).map(({ name }) => name);
    if (!target || !/^receiver:[0-9a-f]{64}$/.test(target) || !names.includes('dsdweb-remote-identity')) {
      throw new Error('Client did not save a receiver identity.');
    }
    // This string is an internal storage lookup used only for the smoke's equality assertion.
    // The invite and private identity are never read or printed.
    return target;
  });
}

async function showReplay(page: Page) {
  const remote = page.getByRole('tabpanel', { name: 'Remote' });
  const observed = remote.getByText('851.375000', { exact: true }).waitFor({ timeout: 9000 });
  // Start observing both together: telemetry is not retained after replay EOF.
  const healthUp = page.getByLabel('Receiver health').getByText('Headless receiver · Up', { exact: true }).waitFor({ timeout: 9000 });
  await issueCommand('replay', false);
  try {
    await Promise.all([observed, healthUp]);
  } catch (error) {
    const health = await page.getByLabel('Receiver health').textContent({ timeout: 500 }).catch(() => undefined);
    const matches = await page.locator('[aria-label="Frequency"]').allTextContents();
    console.error(`Replay observations: receiver Up=${health?.includes('· Up') === true}; frequency nodes=${JSON.stringify(matches)}.`);
    throw error;
  }
  assert.deepEqual(await commandResult('replay'), { ok: true });
  await page.getByLabel('Receiver health').getByText('Headless receiver · Down', { exact: true }).waitFor();
}

const bundle = await readFile(probeFile!);
const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: [`--ignore-certificate-errors-spki-list=${fingerprint}`, '--disable-background-networking',
    '--disable-background-timer-throttling'] });
try {
  // One context stands in for an unchanged persistent browser profile. Reload does not re-use the invite.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (audioMode === '--clear-pcm') await context.addInitScript(observeAudio);
  await context.route('**/*', (route) => {
    return new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort();
  });
  stage = 'unified invite and signed session';
  await issueCommand('issue');
  const invite = await readFile(join(stateDir, 'invite.key'), 'utf8');
  assert(invite.startsWith('dsdweb-invite2.'));
  const page = await context.newPage();
  await page.goto(`${endpoint}/#join=${invite}`);
  await joined(page);
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.getByRole('region', { name: 'Controls' }).count(), 0);
  assert.deepEqual(await issueCommand('counts'), { connected: 1, members: 1, invites: 1 });
  console.log('Unchanged client accepted the unified LAN invite and the host’s signed v3 session.');

  stage = 'real Rust telemetry in client';
  await showReplay(page);
  if (audioMode === '--clear-pcm') assert.equal((await audioStats(page)).tracks, 0);
  assert.equal(await page.getByRole('row', { name: 'Slot 1 call' }).count(), 0);
  console.log('Client showed receiver Up, the pinned fixture’s 851.375000 MHz and EOF Down; unresolved calls were withheld.');

  stage = 'saved reconnect';
  const saved = await savedMembership(page);
  await page.reload();
  await joined(page);
  assert.equal(await savedMembership(page), saved);
  assert.deepEqual(await issueCommand('counts'), { connected: 1, members: 1, invites: 1 });
  console.log('Browser reload reconnected using the saved device and the same one-use membership.');

  stage = 'active revoke and saved reconnect refusal';
  await issueCommand('revoke');
  await page.getByRole('alert').getByText('This device no longer has access.').waitFor();
  await page.getByRole('button', { name: 'Reconnect to Headless receiver' }).click();
  await page.getByRole('alert').getByText('The receiver refused this invite or device.').waitFor();
  assert.equal((await issueCommand('counts')).connected, 0);
  assert.equal((await issueCommand('counts')).invites, 0);
  console.log('Revocation closed the active connection and blocked the saved-device reconnect.');

  stage = 'independent signed permission probe';
  await issueCommand('issue');
  const probeInvite = await readFile(join(stateDir, 'invite.key'), 'utf8');
  // The bridge accepts the designated host origin as a second origin. Give this isolated probe
  // its own page on the client origin, without changing the built app or any of its client pages.
  const probe = await browser.newContext();
  await probe.route(`${endpoint}/__headless-probe`, (route) => route.fulfill({ contentType: 'text/html', body: '<script defer src="/__headless-probe.js"></script>' }));
  await probe.route(`${endpoint}/__headless-probe.js`, (route) => route.fulfill({ contentType: 'text/javascript', body: bundle }));
  await probe.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.fallback() : route.abort());
  const probePage = await probe.newPage();
  await probePage.goto(`${endpoint}/__headless-probe`);
  await probePage.waitForFunction(() => Boolean(window.headlessDeniedProbe));
  assert.equal(await probePage.evaluate((key) => window.headlessDeniedProbe(key), probeInvite), true);
  await probe.close();
  await issueCommand('revoke');
  console.log('Authenticated command probe was denied tuning; the v3 grant contained only live.view and no media track.');

  if (audioMode === '--clear-pcm') {
    stage = 'clear audio grant and non-silent Opus in unchanged client';
    const listenerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await listenerContext.addInitScript(observeAudio);
    await listenerContext.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort());
    const listener = await listenerContext.newPage();
    await listener.goto('about:blank');
    await listener.waitForFunction(() => typeof window.headlessAudioStats === 'function');
    assert.equal((await audioStats(listener)).tracks, 0);
    await issueCommand('issue-audio');
    const audioInvite = await readFile(join(stateDir, 'invite.key'), 'utf8');
    await listener.goto(`${endpoint}/#join=${audioInvite}`);
    await joined(listener, 'Headless clear audio');
    listener.setDefaultTimeout(5000);
    const enable = listener.getByRole('button', { name: 'Enable audio', exact: true });
    stage = 'enable client playback';
    await enable.click({ timeout: 1500 }).catch(() => undefined);
    stage = 'observe negotiated audio track';
    await waitFor(async () => (await audioStats(listener)).tracks === 1 ? true : undefined, 10_000).catch(async (error) => {
      console.error('Audio negotiation observations:', await audioStats(listener).catch(() => 'stats unavailable'));
      throw error;
    });
    const idle = await audioStats(listener);
    stage = 'non-silent Opus from native replay';
    await issueCommand('replay', false);
    await listener.evaluate(() => window.headlessStartAudioMonitor());
    const heard = await waitFor(async () => {
      const stats = await audioStats(listener);
      return stats.opus && stats.packets > idle.packets && stats.rms > 0.002 ? stats : undefined;
    }, 6000).catch(async (error) => {
      console.error('Audio RTP observations:', await audioStats(listener).catch(() => 'stats unavailable'));
      throw error;
    });
    console.log(`Authorized Chrome received non-silent ${replayMode === 'dmr' ? 'DMR' : 'P25 Phase 1'} Opus (${heard.packets} packets, playback RMS ${heard.rms.toFixed(4)}).`);

    stage = 'no post-revoke media';
    await issueCommand('revoke');
    await listener.getByRole('alert').getByText('This device no longer has access.').waitFor();
    await waitFor(async () => !(await audioStats(listener)).open ? true : undefined);
    const revoked = await audioStats(listener);
    assert.deepEqual(await commandResult('replay'), { ok: true });
    assert.deepEqual(await issueCommand('replay'), { ok: true });
    const later = await audioStats(listener);
    assert.equal(later.open, false);
    assert.equal(later.packets, revoked.packets);
    assert.equal(later.energy, revoked.energy);
    assert.equal(later.rms, revoked.rms);
    await listener.getByRole('button', { name: 'Reconnect to Headless receiver' }).click();
    await listener.getByRole('alert').getByText('The receiver refused this invite or device.').waitFor({ timeout: 15_000 });
    assert.equal((await issueCommand('counts')).connected, 0);
    await listenerContext.close();
    console.log('The metadata-only client negotiated no media. Revocation closed the audio peer; a subsequent replay delivered no packets or energy to it.');
  }
  await context.close();
} catch {
  // Test diagnostics must never stringify the invite or reveal it through a navigation error.
  console.error(`LAN smoke failed at: ${stage}.`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
