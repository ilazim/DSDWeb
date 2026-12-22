// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from '@playwright/test';
import { join, resolve } from 'node:path';

const fixtures = resolve('third_party/dsd-neo/tests/fixtures/iq');

export async function openApp(browser: Browser, url: string, remoteDebug = false, lockIdleMs?: number, options?: BrowserContextOptions,
  beforeNavigate?: (context: BrowserContext) => Promise<void>) {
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
  await beforeNavigate?.(context);
  const page = await context.newPage();
  await page.goto(url);
  return { page, context };
}

const peerStates = (page: Page) => page.evaluate(() => ((window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? [])
  .map((peer) => `connection=${peer.connectionState} ice=${peer.iceConnectionState} gathering=${peer.iceGatheringState} signaling=${peer.signalingState}`));

export const forceTransportFailure = (page: Page) => page.evaluate(() => {
  const peers = (window as Window & { __peers?: RTCPeerConnection[] }).__peers;
  const current = peers?.filter(peer => peer.connectionState === 'connected').at(-1);
  if (!current) throw new Error('No connected peer');
  // Signal a client-side loss before the host sees the old peer close.
  Object.defineProperty(current, 'connectionState', { configurable: true, value: 'failed' });
  current.dispatchEvent(new Event('connectionstatechange'));
});

/**
 * Waits for the client to be connected: first the WebRTC connection itself, then the signed handshake showing on screen.
 * On failure log only peer states and the selected pair's candidate types, without addresses or SDP.
 */
export async function expectConnected(client: Page, host?: Page) {
  try {
    await expect.poll(async () => (await peerStates(client)).some((state) => state.startsWith('connection=connected')), { timeout: 60_000, intervals: [250, 500, 1000] }).toBe(true);
    await expect(client.getByLabel('Connection')).toBeVisible({ timeout: 20_000 });
  } catch (error) {
    const history = (page: Page) => page.evaluate(() => (window as unknown as { __peerHistory?: string[] }).__peerHistory ?? []).catch(() => []);
    console.log('client peers:', JSON.stringify(await peerStates(client).catch(() => [])), JSON.stringify(await history(client)),
      'selected ICE pairs:', JSON.stringify(await peerCandidates(client).catch(() => [])));
    console.log('client says:', JSON.stringify(await client.getByRole('alert').allTextContents().catch(() => [])));
    if (host) console.log('host peers:', JSON.stringify(await peerStates(host).catch(() => [])), JSON.stringify(await history(host)),
      'selected ICE pairs:', JSON.stringify(await peerCandidates(host).catch(() => [])));
    throw error;
  }
}

function peerCandidates(page: Page) {
  return page.evaluate(async () => Promise.all(
    ((window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? []).map(async (peer) => {
      const stats = await peer.getStats();
      const transport = [...stats.values()].find((stat) => stat.type === 'transport' && stat.selectedCandidatePairId);
      const pair = transport && stats.get(transport.selectedCandidatePairId);
      const kind = (value: unknown) => ['host', 'srflx', 'prflx', 'relay'].includes(String(value)) ? String(value) : 'unknown';
      return pair ? { local: kind(stats.get(pair.localCandidateId)?.candidateType),
        remote: kind(stats.get(pair.remoteCandidateId)?.candidateType) } : null;
    }),
  ));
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

const testBridge = 'https://lan-pair.test';
const mailboxes = new WeakMap<Page, string>();

/** Uses an in-process mailbox per host while exercising real WebRTC and the browser pairing UI. */
export async function setupLan(host: Page, client: Page, bridge?: string) {
  let endpoint = mailboxes.get(host);
  if (!endpoint) {
    endpoint = bridge ?? testBridge.replace('lan-pair', `lan-pair-${crypto.randomUUID()}`);
    mailboxes.set(host, endpoint);
    const pending = new Map<string, { code: string; claimed: boolean; finish(answer: string): void }>();
    await host.context().route(`${endpoint}/lan-pair/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/offers')) {
        const offers = [...pending].filter(([, item]) => !item.claimed).map(([id, item]) => {
          item.claimed = true;
          return { id, code: item.code };
        });
        await route.fulfill({ json: offers });
      } else {
        pending.get(path.split('/').at(-1) ?? '')?.finish(route.request().postData() ?? '');
        await route.fulfill({ status: 204 });
      }
    });
    const mailbox = endpoint;
    await host.getByLabel('Share this receiver').check();
    await host.getByLabel('LAN bridge address').fill(mailbox);
    await host.getByLabel('LAN bridge host token').fill('test-host-token');
    await host.getByRole('button', { name: 'Connect LAN bridge' }).click();
    await expect(host.getByText('LAN bridge ready.')).toBeVisible();
    lanOffers.set(host, (route) => new Promise<void>((resolve, reject) => {
      const id = crypto.randomUUID();
      const finish = (answer: string) => {
        clearTimeout(timer);
        pending.delete(id);
        void route.fulfill({ status: answer ? 200 : 403, body: answer }).then(resolve, reject);
      };
      const timer = setTimeout(() => finish(''), 25_000);
      pending.set(id, { code: route.request().postData() ?? '', claimed: false, finish });
    }));
  }
  await client.context().route(`${endpoint}/lan-pair/offer`, lanOffers.get(host)!);
}

const lanOffers = new WeakMap<Page, Parameters<Page['route']>[1]>();

/** Opens the Share tab on its LAN controls when the hosted invite path is also available. */
export async function openShare(host: Page) {
  await host.getByRole('tab', { name: 'Share' }).click();
  // The panel opens its stores asynchronously: wait for it before deciding whether the mode switch exists.
  await expect(host.getByLabel('Share this receiver')).toBeVisible();
  const offline = host.getByRole('group', { name: 'Sharing mode' }).getByRole('button', { name: 'LAN without internet' });
  if (await offline.count()) await offline.click();
}

export const remoteTab = (client: Page, name: string) => client.getByRole('tablist', { name: 'Remote client views' }).getByRole('tab', { name, exact: true });

export async function enterInvite(client: Page, invite: string) {
  await client.getByLabel('Invite key or link').evaluate((field, key) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', key);
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, invite);
}

/** Shares one key; a paste starts the connection with no further action on either device. */
export async function pair(host: Page, client: Page, role: string, name: string, viaLink = false, uses?: number) {
  return pairLan(host, client, role, name, { viaLink, uses });
}

export async function pairReceiverInvite(host: Page, client: Page, name: string) {
  return pairLan(host, client, 'Listener', name, { viaLink: true, receiverInvite: true });
}

async function pairLan(host: Page, client: Page, role: string, name: string, { viaLink, uses, receiverInvite }: {
  viaLink?: boolean; uses?: number; receiverInvite?: boolean;
}) {
  if (!receiverInvite) await useLegacyShare(host);
  await openShare(host);
  await setupLan(host, client);
  await host.getByLabel('Invite role').selectOption({ label: role });
  await host.getByLabel('Receiver name', { exact: true }).fill('Roof receiver');
  if (uses !== undefined) await host.getByLabel('Invite uses').fill(String(uses));
  // An earlier pairing leaves its invite on screen; wait for the new one so the old, used one is never handed to the client.
  const invitebox = host.getByLabel('Invite text');
  const before = (await invitebox.count()) ? await invitebox.inputValue() : '';
  await host.getByRole('button', { name: 'Create invite' }).click();
  await expect(invitebox).not.toHaveValue(before);
  const invite = await invitebox.inputValue();
  expect(invite).toMatch(receiverInvite ? /^dsdweb-invite2\./ : /^dsdweb-invite1\./);
  await expect(host.getByRole('img', { name: 'Invite QR code' })).toBeVisible();

  if (await client.getByRole('tab', { name: 'Remote' }).isVisible()) {
    await client.getByRole('tab', { name: 'Remote' }).click();
  }
  await client.getByLabel('Device name', { exact: true }).fill(name);
  if (viaLink) {
    await client.evaluate((key) => { location.hash = `join=${key}`; }, invite);
  } else {
    await enterInvite(client, invite);
  }
  try { await expect(client.getByLabel('Connection')).toBeVisible({ timeout: 30_000 }); }
  catch (error) {
    console.log('Pairing alerts:', await client.getByRole('alert').allTextContents(), await host.getByRole('alert').allTextContents());
    throw error;
  }
  await expect(client.getByLabel('Connection').getByText(role, { exact: true })).toBeVisible();
  await expect(client.getByLabel('Answer code')).toHaveCount(0);
  await expect(host.getByRole('button', { name: 'Review offer' })).toHaveCount(0);
  return { invite };
}

/** Old issued invites and grants are exercised against the unchanged issuer in the fixture build. */
export async function useLegacyShare(host: Page) {
  const url = new URL(host.url());
  if (url.searchParams.has('legacy-share')) return;
  await host.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.set('legacy-share', '1');
    history.replaceState(null, '', url);
  });
}
