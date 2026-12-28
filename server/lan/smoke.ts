// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, type Page } from '@playwright/test';
import type {} from './probe';
import { liveWindowMs, type ReceiverCounts } from './receiver-acceptance';

const [endpoint, directory, fingerprint, probeOrCli, audioMode, replayMode, liveSeconds] = process.argv.slice(2);
if (![endpoint, directory, fingerprint, probeOrCli].every(Boolean)) throw new Error('Missing smoke arguments.');
const stateDir = directory!;
const packaged = audioMode === '--packaged-dmr';
const runFile = promisify(execFile);
const packageCommand = async (verb: string) => (await runFile(process.execPath, [probeOrCli!, verb, stateDir],
  { windowsHide: true, timeout: 22_000 })).stdout.trim();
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

async function commandResult(name: string, timeout?: number) {
  const path = join(stateDir, `${name}.done`);
  const result = await waitFor(async () => {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }, timeout);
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
  const ice: { state: RTCIceConnectionState; localCount: number; remoteCount: number }[] = [];
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config);
      peers.push(this);
      const stats = { state: this.iceConnectionState, localCount: 0, remoteCount: 0 };
      ice.push(stats);
      this.addEventListener('icecandidate', ({ candidate }) => { if (candidate) stats.localCount++; });
      this.addEventListener('iceconnectionstatechange', () => {
        if (this.iceConnectionState !== 'closed') stats.state = this.iceConnectionState;
      });
      this.addEventListener('signalingstatechange', () => {
        stats.remoteCount = Math.max(stats.remoteCount, this.remoteDescription?.sdp.match(/^a=candidate:.+$/gm)?.length ?? 0);
      });
    }
  };
  let packets = 0;
  let energy = 0;
  let opus = false;
  let rms = 0;
  let monitor = false;
  let nonSilent = 0;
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
      const level = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
      rms = Math.max(rms, level);
      if (level > 0.002) nonSilent++;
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
    return { packets, energy, opus, rms, nonSilent, tracks: peers.flatMap((peer) => peer.getReceivers()).filter((rx) => rx.track.kind === 'audio').length,
      open: peers.some((peer) => peer.connectionState === 'connected'), ice };
  } });
}

declare global { interface Window {
  headlessStartAudioMonitor(): void;
  headlessAudioStats(): Promise<{ packets: number; energy: number; opus: boolean; rms: number; nonSilent: number; tracks: number; open: boolean;
    ice: { state: RTCIceConnectionState; localCount: number; remoteCount: number }[] }>;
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

async function acceptDmr(listener: Page, mode: 'live' | 'fixture') {
  const live = mode === 'live';
  const limit = live ? liveWindowMs(liveSeconds) : 15_000;
  const action = live ? 'receive' : 'replay';
  const health = listener.getByLabel('Receiver health');
  const down = health.getByText('Headless receiver · Down', { exact: true });
  stage = 'one-use audio grant before receiver start';
  assert.equal(await issueCommand('receiver-counts'), null);
  await issueCommand('issue-audio');
  const invite = await readFile(join(stateDir, 'invite.key'), 'utf8');
  assert(invite.startsWith('dsdweb-invite2.'));
  await listener.goto(`${endpoint}/#join=${invite}`);
  await joined(listener, 'Headless clear audio');
  assert.equal(new URL(listener.url()).hash, '');
  assert.equal(await listener.getByRole('button', { name: 'Record audio' }).count(), 0);
  assert.equal(await listener.getByRole('region', { name: 'Controls' }).count(), 0);
  assert.deepEqual(await issueCommand('counts'), { connected: 1, members: 1, invites: 1 });
  await savedMembership(listener);
  await down.waitFor();
  assert.equal(await issueCommand('receiver-counts'), null);
  await listener.getByRole('button', { name: 'Enable audio', exact: true }).click({ timeout: 1500 }).catch(() => undefined);
  await waitFor(async () => (await audioStats(listener)).tracks === 1 ? true : undefined, 10_000);
  const idle = await audioStats(listener);
  await listener.evaluate(() => window.headlessStartAudioMonitor());
  console.log('Signed one-use audio grant and playback track ready before receiver start.');
  stage = 'bounded receiver session';
  await issueCommand(action, false);
  // The child has its own deadline; sample recovery counters while the peer is actually connected.
  const end = Date.now() + limit + (live ? 6000 : 4000);
  let counts: ReceiverCounts | null = null;
  let heard = false;
  let afterGap = false;
  let gapSamples: number | undefined;
  let showedUp = false;
  while (Date.now() < end) {
    counts = await issueCommand('receiver-counts');
    const stats = await audioStats(listener);
    showedUp ||= await health.getByText('Headless receiver · Up', { exact: true }).isVisible();
    if (counts?.globalResets && !counts.afterResetNonSilent && counts.running) gapSamples = stats.nonSilent;
    const positive = stats.opus && stats.packets > idle.packets && stats.nonSilent > idle.nonSilent;
    heard ||= positive && Boolean(counts?.nonSilent.some((count) => count > 0));
    afterGap ||= gapSamples !== undefined && Boolean(counts?.afterResetNonSilent) && stats.opus && stats.nonSilent > gapSamples;
    if (counts && !counts.running) break;
    assert(stats.open);
    await sleep(150);
  }
  assert(counts && !counts.running);
  const result = await commandResult(action, 6000);
  assert.deepEqual(result.receiver, counts);
  console.log(`Receiver elapsed ${(counts.elapsedMs / 1000).toFixed(1)} s; telemetry ready=${counts.ready}; exit=${counts.exitCode}; watchdog stop=${counts.forcedStop}.`);
  if (live) console.log(`Programmed deadline reaped: ${counts.deadlineReaped === true}.`);
  console.log(`DMR checked frames: slot 1=${counts.checked[0]}, slot 2=${counts.checked[1]}; non-silent: slot 1=${counts.nonSilent[0]}, slot 2=${counts.nonSilent[1]}.`);
  console.log(`PCM resets=${counts.resets} (both slots=${counts.globalResets}); post-reset non-silent frames=${counts.afterResetNonSilent}; retrying health events=${counts.retries}; post-gap playback observed=${afterGap}.`);
  stage = 'receiver stop and queue drain';
  await down.waitFor({ timeout: 6000 });
  const stopped = await audioStats(listener);
  // The negotiated track may continue sending silence until revoked. Check playback activity, not packet count.
  await sleep(700);
  const drained = await audioStats(listener);
  await sleep(500);
  assert.equal((await audioStats(listener)).nonSilent, drained.nonSilent);
  stage = 'audio revocation and saved reconnect refusal';
  await issueCommand('revoke');
  await listener.getByRole('alert').getByText('This device no longer has access.').waitFor({ timeout: 6000 });
  await waitFor(async () => !(await audioStats(listener)).open ? true : undefined, 5000);
  const revoked = await audioStats(listener);
  await listener.getByRole('button', { name: 'Reconnect to Headless receiver' }).click();
  await listener.getByRole('alert').getByText('The receiver refused this invite or device.').waitFor({ timeout: 15_000 });
  const later = await audioStats(listener);
  assert.equal(later.open, false);
  assert.equal(later.packets, revoked.packets);
  assert.equal(later.nonSilent, revoked.nonSilent);
  assert.equal((await issueCommand('counts')).connected, 0);
  console.log('Receiver stopped and playback drained; revocation closed the audio peer and refused saved reconnect.');
  stage = 'acceptance criteria';
  assert(result.ok);
  assert(counts.ready && counts.down && showedUp && !counts.forcedStop);
  assert.equal(counts.exitCode, live ? 1 : 0);
  if (live) assert.equal(counts.deadlineReaped, true);
  if (!live) assert(gapSamples !== undefined && gapSamples > 0 && counts.afterResetNonSilent > 0 && afterGap);
  if (live && !counts.nonSilent.some(Boolean)) {
    console.log('Inconclusive: no non-silent checked CC1/TG1 frames during the receive window.');
    process.exitCode = 3;
  } else {
    assert(heard);
    console.log(`Verified non-silent DMR Opus: ${stopped.packets - idle.packets} additional RTP packets, peak playback RMS ${stopped.rms.toFixed(4)}.`);
  }
}

const bundle = packaged ? undefined : await readFile(probeOrCli!);
const browser = await chromium.launch({ ...(process.platform === 'win32' && { channel: 'chrome' }), headless: true,
  args: [...(fingerprint !== '-' ? [`--ignore-certificate-errors-spki-list=${fingerprint}`] : []), '--disable-background-networking',
    '--disable-background-timer-throttling'] });

async function packagedReplay(page: Page) {
  stage = 'packaged host issue-audio';
  await packageCommand('issue-audio');
  const invite = await readFile(join(stateDir, 'invite.key'), 'utf8');
  assert(invite.startsWith('dsdweb-invite2.'));
  stage = 'packaged guest HTTPS navigation';
  const offerStatuses: number[] = [];
  page.on('response', (response) => {
    if (response.url() === `${endpoint}/lan-pair/offer`) offerStatuses.push(response.status());
  });
  await page.goto(`${endpoint}/#join=${invite}`);
  stage = 'packaged guest signed one-use pairing';
  await joined(page, 'Headless clear audio').catch(async (error) => {
    console.error(`Guest offer status: ${offerStatuses.join(', ') || 'no response'}; ICE: ${JSON.stringify((await audioStats(page)).ice)}.`);
    throw error;
  });
  assert.equal(new URL(page.url()).hash, '');
  const saved = await savedMembership(page);
  stage = 'packaged guest saved reconnect';
  await page.reload();
  await joined(page, 'Headless clear audio');
  assert.equal(await savedMembership(page), saved);
  assert.deepEqual(JSON.parse(await packageCommand('counts')), { connected: 1, members: 1, invites: 1 });
  console.log('Signed one-use LAN invite accepted; the saved device reconnected without a second use.');
  stage = 'packaged host non-silent Opus';
  await page.getByRole('button', { name: 'Enable audio', exact: true }).click({ timeout: 1500 }).catch(() => undefined);
  await waitFor(async () => (await audioStats(page)).tracks === 1 ? true : undefined, 10_000);
  await page.evaluate(() => window.headlessStartAudioMonitor());
  const before = await audioStats(page);
  const replay = packageCommand('replay');
  void replay.catch(() => undefined);
  const playing = await waitFor(async () => {
    const stats = await audioStats(page);
    return stats.opus && stats.packets > before.packets && stats.nonSilent > before.nonSilent ? stats : undefined;
  }, 6500);
  assert.equal(await replay, 'Receiver operation finished.');
  await page.getByLabel('Receiver health').getByText('Headless receiver · Down', { exact: true }).waitFor({ timeout: 6000 });
  console.log(`Non-silent decoded DMR Opus: ${playing.packets - before.packets} additional RTP packets, playback RMS ${playing.rms.toFixed(4)}.`);
  stage = 'packaged host revocation';
  await packageCommand('revoke');
  await page.getByRole('alert').getByText('This device no longer has access.').waitFor({ timeout: 6000 });
  await waitFor(async () => !(await audioStats(page)).open ? true : undefined, 6000);
  const revoked = await audioStats(page);
  await page.getByRole('button', { name: 'Reconnect to Headless receiver' }).click();
  await page.getByRole('alert').getByText('The receiver refused this invite or device.').waitFor({ timeout: 15_000 });
  const after = await audioStats(page);
  assert.equal(after.open, false);
  assert.equal(after.packets, revoked.packets);
  assert.equal(after.nonSilent, revoked.nonSilent);
  assert.deepEqual(JSON.parse(await packageCommand('counts')), { connected: 0, members: 0, invites: 0 });
  console.log('Revocation closed playback and refused the saved device.');
}
async function smokeReplay() {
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
  await probe.route(`${endpoint}/__headless-probe.js`, (route) => route.fulfill({ contentType: 'text/javascript', body: bundle! }));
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
}

const acceptanceMode = audioMode === '--accept-live' ? 'live' : audioMode === '--accept-fixture' ? 'fixture' : undefined;
try {
  if (acceptanceMode || packaged) {
    const isolated = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: false });
    await isolated.addInitScript(observeAudio);
    await isolated.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort());
    const page = await isolated.newPage();
    page.setDefaultTimeout(5000);
    if (acceptanceMode) await acceptDmr(page, acceptanceMode);
    else await packagedReplay(page);
    await isolated.close();
  } else {
    await smokeReplay();
  }
} catch {
  // Test diagnostics must never stringify the invite or reveal it through a navigation error.
  console.error(`LAN smoke failed at: ${stage}.`);
  process.exitCode = 1;
} finally {
  if (acceptanceMode) await issueCommand('stop', false).catch(() => undefined);
  if (packaged) {
    try { await packageCommand('stop'); }
    catch { console.error('Packaged host did not acknowledge stop.'); process.exitCode = 1; }
  }
  await browser.close();
}
