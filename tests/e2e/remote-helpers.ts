// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { join, resolve } from 'node:path';

const fixtures = resolve('third_party/dsd-neo/tests/fixtures/iq');

export async function openApp(browser: Browser, url: string, remoteDebug = false, lockIdleMs?: number, options?: BrowserContextOptions) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  await context.addInitScript(({ debug, idle }) => {
    localStorage.setItem('dsdweb.theme', 'dark');
    if (debug) localStorage.setItem('dsdweb.remote.debug', '1');
    if (idle) localStorage.setItem('dsdweb.remote.lockIdleMs', String(idle));
    // Keep every peer connection so a failed wait can say what state it was in.
    const peers: RTCPeerConnection[] = [];
    const Native = window.RTCPeerConnection;
    const history: string[] = [];
    const started = Date.now();
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        peers.push(this);
        const note = (what: string) => history.push(`+${Date.now() - started}ms ${what} connection=${this.connectionState} ice=${this.iceConnectionState}`);
        this.addEventListener('connectionstatechange', () => note('connectionstatechange'));
        this.addEventListener('iceconnectionstatechange', () => note('iceconnectionstatechange'));
        this.addEventListener('datachannel', (event) => { const channel = (event as RTCDataChannelEvent).channel; note(`datachannel ${channel.label}`); channel.addEventListener('close', () => note(`close ${channel.label}`)); });
      }
    };
    (window as unknown as { __peers: RTCPeerConnection[]; __peerHistory: string[] }).__peers = peers;
    (window as unknown as { __peerHistory: string[] }).__peerHistory = history;
  }, { debug: remoteDebug, idle: lockIdleMs });
  const page = await context.newPage();
  await page.goto(url);
  return { page, context };
}

const peerStates = (page: Page) => page.evaluate(() => ((window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? [])
  .map((peer) => `connection=${peer.connectionState} ice=${peer.iceConnectionState} gathering=${peer.iceGatheringState} signaling=${peer.signalingState}`));

/**
 * Waits for the client to be connected: first the WebRTC connection itself, then the signed handshake showing on screen.
 * On failure the peer connection and ICE states of both pages are logged, so a slow runner can be told from a broken connection.
 */
export async function expectConnected(client: Page, host?: Page) {
  try {
    await expect.poll(async () => (await peerStates(client)).some((state) => state.startsWith('connection=connected')), { timeout: 60_000, intervals: [250, 500, 1000] }).toBe(true);
    await expect(client.getByLabel('Connection')).toBeVisible({ timeout: 20_000 });
  } catch (error) {
    const history = (page: Page) => page.evaluate(() => (window as unknown as { __peerHistory?: string[] }).__peerHistory ?? []).catch(() => []);
    console.log('client peers:', JSON.stringify(await peerStates(client).catch(() => [])), JSON.stringify(await history(client)));
    console.log('client says:', JSON.stringify(await client.getByRole('alert').allTextContents().catch(() => [])));
    if (host) console.log('host peers:', JSON.stringify(await peerStates(host).catch(() => [])), JSON.stringify(await history(host)));
    throw error;
  }
}

export async function replay(page: Page, fixture: string, mode = 'p25-phase1') {
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await page.getByLabel('Input source').selectOption('iq');
  await page.getByLabel('I/Q sidecar').setInputFiles(join(fixtures, `${fixture}.iq.json`));
  await page.getByLabel('I/Q data').setInputFiles(join(fixtures, `${fixture}.iq`));
  await page.getByLabel('Decode mode').selectOption(mode);
  await page.getByRole('button', { name: 'Start decode' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
}

/** Opens the Share tab on its offline LAN pairing controls (the Internet mode is the default when the hosted project is configured). */
export async function openShare(host: Page) {
  await host.getByRole('tab', { name: 'Share' }).click();
  // The panel opens its stores asynchronously: wait for it before deciding whether the mode switch exists.
  await expect(host.getByLabel('Share this receiver')).toBeVisible();
  const lan = host.getByRole('group', { name: 'Sharing mode' }).getByRole('button', { name: 'LAN' });
  if (await lan.count()) await lan.click();
}

/** Walks the whole manual pairing through the UI: invite, offer, review, approve, answer, connect. */
export async function pair(host: Page, client: Page, role: string, name: string) {
  await openShare(host);
  await host.getByLabel('Share this receiver').check();
  await host.getByLabel('Invite role').selectOption({ label: role });
  await host.getByLabel('Receiver name').fill('Roof receiver');
  // An earlier pairing leaves its invite on screen; wait for the new one so the old, used one is never handed to the client.
  const invitebox = host.getByLabel('Invite text');
  const before = (await invitebox.count()) ? await invitebox.inputValue() : '';
  await host.getByRole('button', { name: 'Create invite' }).click();
  await expect(invitebox).not.toHaveValue(before);
  const invite = await invitebox.inputValue();
  expect(invite).toMatch(/^dsdweb-invite1\./);
  await expect(host.getByRole('img', { name: 'Invite QR code' })).toBeVisible();

  if (await client.getByRole('tab', { name: 'Remote' }).isVisible()) {
    await client.getByRole('tab', { name: 'Remote' }).click();
  }
  const offline = client.getByRole('button', { name: 'Pair without internet' });
  if (await offline.isVisible()) await offline.click();
  await client.getByLabel('Invite', { exact: true }).fill(invite);
  await client.getByLabel('Device name', { exact: true }).fill(name);
  await client.getByRole('button', { name: 'Create offer' }).click();
  const offer = await client.getByLabel('Offer code').inputValue();
  expect(offer).toMatch(/^dsdweb-pair1\./);
  await expect(client.getByRole('img', { name: 'Offer QR code' })).toBeVisible();

  await host.getByLabel('Offer code').fill(offer);
  await host.getByRole('button', { name: 'Review offer' }).click();
  const review = host.getByLabel('Pairing review');
  await expect(review.getByText(name, { exact: true })).toBeVisible();
  const safety = (await review.locator('div', { hasText: /^Safety number/ }).locator('dd').first().textContent())!.trim();
  expect(safety).toMatch(/^\d{4}( \d{4}){4}$/);
  await expect(host.getByLabel('Approve as')).toHaveValue(role.toLowerCase());
  await host.getByRole('button', { name: 'Approve' }).click();
  const answer = await host.getByLabel('Answer code').inputValue();

  await client.getByLabel('Answer code').fill(answer);
  await client.getByRole('button', { name: 'Connect', exact: true }).click();
  await expectConnected(client, host);
  await expect(client.getByLabel('Connection').getByText(safety)).toBeVisible();
  await host.getByRole('button', { name: 'Done' }).click();
  return { invite, safety };
}
