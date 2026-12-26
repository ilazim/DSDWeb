// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { enterInvite, openApp } from '../e2e/remote-helpers';
import { hostedTestBackend } from '../e2e/remote-hosted-backend';
import { PROTOCOL_VERSION } from '../../packages/remote/src/protocol';
import { issueInviteCommand } from '../../packages/remote/src/invite-issuance';
import { qrModules } from '../../apps/web/src/qr-code';

const deployed = 'https://dsdweb-preview.lazim99.workers.dev';
const fixtureRpc = 'https://dsdweb-rpc.test';
const lanOffer = '/lan-pair/offer';
const rpc = (name: string) => `/rest/v1/rpc/remote_${name}`;

function origin(value: string | undefined, name: string) {
  const url = new URL(value ?? 'about:blank');
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/` || url.username || url.password) {
    throw new Error(`${name} must be an HTTPS origin.`);
  }
  return url.origin;
}

async function setupContext(context: BrowserContext, allowed: string[], localAccess?: string) {
  // A misconfigured preview build cannot register anything against a different project.
  await context.route('**/*', (route) => allowed.includes(new URL(route.request().url()).origin)
    ? route.fallback() : route.abort('addressunreachable'));
  if (localAccess) await context.grantPermissions(['local-network-access'], { origin: localAccess });
}

async function watchPeerCommands(context: BrowserContext) {
  await context.addInitScript(() => {
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (label, options) {
      const channel = create.call(this, label, options);
      if (label === 'live') Object.assign(window, { acceptanceChannel: channel });
      return channel;
    };
  });
}

async function expectDirect(page: Page, role: string, offline = false) {
  await expect(page.getByLabel('Connection').getByText(role, { exact: true })).toBeVisible({ timeout: 30_000 });
  const selected = await page.evaluate(async () => {
    const peers = (window as Window & { __peers?: RTCPeerConnection[] }).__peers;
    const peer = peers?.filter((item) => item.connectionState === 'connected').at(-1);
    if (!peer) return;
    const stats = await peer.getStats();
    const pairId = [...stats.values()].find((report) => report.type === 'transport')?.selectedCandidatePairId;
    const pair = pairId && stats.get(pairId);
    if (!pair) return;
    return { candidates: [stats.get(pair.localCandidateId)?.candidateType, stats.get(pair.remoteCandidateId)?.candidateType],
      servers: peer.getConfiguration().iceServers?.length };
  });
  const kinds = ['host', 'srflx', 'prflx'];
  expect(selected?.candidates.every((candidate) => kinds.includes(candidate)), 'selected WebRTC pair is direct').toBe(true);
  if (offline) expect(selected).toEqual({ candidates: ['host', 'host'], servers: 0 });
  return selected!.candidates;
}

function observeRoutes(context: BrowserContext) {
  const routes: string[] = [];
  context.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path === lanOffer) routes.push('LAN');
    if (path === rpc('receiver_submit_offer')) routes.push('hosted');
    if (path === rpc('receiver_open_attempt') && request.postDataJSON().use_relay) routes.push('relay offer');
    if (path === rpc('receiver_guest_relay')) routes.push('relay lookup');
  });
  return routes;
}

test('one unified invite spans LAN, hosted direct and offline bridge access', async ({ browser }) => {
  const mode = process.env.DSDWEB_PREVIEW_TEST_MODE;
  test.skip(mode !== 'preview' && mode !== 'isolated', 'Run the dedicated preview fixture explicitly.');
  const isolated = mode === 'isolated';
  const site = isolated ? origin(process.env.DSDWEB_PREVIEW_LOCAL_URL, 'DSDWEB_PREVIEW_LOCAL_URL') : deployed;
  const api = isolated ? fixtureRpc : origin(process.env.DSDWEB_PREVIEW_RPC_ORIGIN, 'DSDWEB_PREVIEW_RPC_ORIGIN');
  const config = parseEnv(readFileSync(new URL('../../apps/web/.env.production', import.meta.url), 'utf8'));
  if (!isolated && api !== origin(config.VITE_SUPABASE_URL, 'configured Supabase URL')) {
    throw new Error('Preview acceptance must use the configured shared project.');
  }
  const publishableKey = isolated ? 'sb_publishable_local_e2e' : config.VITE_SUPABASE_ANON_KEY;
  if (!publishableKey?.startsWith('sb_publishable_')) throw new Error('The fixture requires the configured publishable key.');
  const bridge = origin(process.env.DSDWEB_PREVIEW_BRIDGE_URL, 'DSDWEB_PREVIEW_BRIDGE_URL');
  const token = process.env.DSDWEB_PREVIEW_BRIDGE_TOKEN;
  if (!token || site === bridge || bridge === api || site === api || (isolated &&
    [site, bridge].some((value) => new URL(value).hostname !== '127.0.0.1'))) throw new Error('Invalid acceptance origins or missing bridge token.');

  const backend = isolated ? await hostedTestBackend() : undefined;
  const contexts: BrowserContext[] = [];
  const receiverName = `e2e-unified-${randomUUID()}`;
  const allowed = [site, bridge, api];
  let registration: { owner_credential: string; public_key: string } | undefined;
  let host: Page | undefined;
  let stage = 'load preview';
  let failed = false;
  let cleanupFailed = false;
  const step = (name: string) => { stage = name; };
  const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' } as const;
  const online = async (context: BrowserContext) => {
    contexts.push(context);
    await setupContext(context, allowed, site);
    await backend?.intercept(context);
  };

  try {
    ({ page: host } = await openApp(browser, site, false, undefined, { serviceWorkers: 'block' }, async (context) => {
      await online(context);
    }));
    const panel = host;
    await panel.route(`${api}${rpc('host_register')}`, (route) => {
      const request = route.request();
      if (request.method() !== 'POST') return route.fallback();
      const { receiver_name, owner_credential, public_key } = request.postDataJSON();
      if (registration || receiver_name !== receiverName || typeof owner_credential !== 'string' || typeof public_key !== 'string') {
        return route.abort();
      }
      // Keep the disposable registration's own capability in memory so cleanup also works after a lost response.
      registration = { owner_credential, public_key };
      return route.fallback();
    });
    expect(new URL(panel.url()).origin).toBe(site);
    await panel.getByRole('tab', { name: 'Share' }).click();
    await expect(panel.getByRole('heading', { name: 'New receiver invite' })).toBeVisible();
    await panel.getByLabel('Share this receiver').check();

    step('verify and connect HTTPS bridge');
    await panel.getByLabel('LAN bridge address').fill(bridge);
    await panel.getByLabel('LAN bridge host token').fill(token);
    await panel.getByRole('button', { name: 'Connect LAN bridge' }).click();
    await expect(panel.getByText('LAN bridge ready.', { exact: true })).toBeVisible();

    step('register disposable receiver and verify mailbox');
    await panel.getByLabel('Hosted receiver name').fill(receiverName);
    await panel.getByRole('button', { name: 'Register for internet sharing' }).click();
    await expect(panel.getByText('Internet route ready.', { exact: true })).toBeVisible();
    expect(Boolean(registration), 'registration went to the expected project').toBe(true);

    step('issue Owner grant on the receiver and open on phone');
    await panel.getByLabel('Invite role').selectOption('owner');
    await panel.getByLabel('Receiver name', { exact: true }).fill('Acceptance Owner');
    await panel.getByLabel('Invite validity in hours').fill('1');
    await panel.getByRole('button', { name: 'Create invite', exact: true }).click();
    const ownerKey = await panel.getByLabel('Invite text').inputValue();
    expect(ownerKey.startsWith('dsdweb-invite2.')).toBe(true);
    const phone = await openApp(browser, `${site}/?remote=1`, false, undefined, mobile, online);
    await enterInvite(phone.page, ownerKey);
    await expectDirect(phone.page, 'Owner');

    step('issue one dual-route Operator invite from the Owner phone');
    await phone.page.getByText('Share an invite', { exact: true }).click();
    await phone.page.getByLabel('Guest invite role').selectOption('operator');
    await phone.page.getByLabel('Invite receiver name').fill('Acceptance Operator');
    await phone.page.getByLabel('Guest invite uses').fill('2');
    await phone.page.getByLabel('Invite validity in hours').fill('1');
    await phone.page.getByRole('button', { name: 'Create receiver invite' }).click();
    const key = await phone.page.getByLabel('Issued invite key').inputValue();
    expect(key.startsWith('dsdweb-invite2.')).toBe(true);
    const qr = phone.page.getByRole('img', { name: 'Issued invite QR code' });
    await expect(qr).toBeVisible();
    const path = qrModules(`${site}/#join=${key}`)?.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x + 3} ${y + 3}h1v1h-1z`] : [])).join('');
    expect(Boolean(path) && (await qr.locator('path').getAttribute('d')) === path, 'QR encodes the canonical preview link').toBe(true);
    const invite = panel.getByRole('table', { name: 'Open invites' }).getByRole('row', { name: /Acceptance Operator/ });
    await expect(invite).toContainText('Local network and internet');

    step('admit Operator over LAN and verify the host refuses issuance');
    let routes: string[] = [];
    const operator = await openApp(browser, `${site}/?remote=1`, false, undefined, mobile, async (context) => {
      await online(context);
      routes = observeRoutes(context);
      await watchPeerCommands(context);
    });
    await operator.page.getByLabel('Device name', { exact: true }).fill('Acceptance phone');
    await enterInvite(operator.page, key);
    const lanPair = await expectDirect(operator.page, 'Operator');
    expect(routes).toEqual(['LAN']);
    await expect(invite).toContainText('1/2');
    await expect(operator.page.getByText('Share an invite', { exact: true })).toHaveCount(0);
    const denied = await operator.page.evaluate(({ v, command }) => {
      const channel = (window as Window & { acceptanceChannel?: RTCDataChannel }).acceptanceChannel;
      if (!channel) throw new Error('No connected data channel.');
      const id = 'preview-acceptance-operator';
      return new Promise<string>((resolve, reject) => {
        const receive = ({ data }: MessageEvent<string>) => {
          const reply = JSON.parse(data);
          if (reply.type !== 'reply' || reply.id !== id) return;
          channel.removeEventListener('message', receive);
          clearTimeout(timer);
          resolve(reply.ok ? 'accepted' : reply.error.code);
        };
        const timer = setTimeout(() => {
          channel.removeEventListener('message', receive);
          reject(new Error('Host did not reply to issuance request.'));
        }, 5000);
        channel.addEventListener('message', receive);
        channel.send(JSON.stringify({ v, type: 'request', id, command, params: { role: 'listener', label: 'Acceptance denial', hours: 1, uses: 1 } }));
      });
    }, { v: PROTOCOL_VERSION, command: issueInviteCommand });
    expect(denied).toBe('denied');

    const member = panel.getByRole('table', { name: 'Members', exact: true }).getByRole('row', { name: /Acceptance phone/ });
    const memberPin = await member.locator('[title]').getAttribute('title');
    expect(Boolean(memberPin)).toBe(true);
    step('saved reconnect over hosted signaling and back to LAN');
    const bridgeOffer = `${bridge}${lanOffer}`;
    await operator.page.route(bridgeOffer, (route) => route.abort('addressunreachable'));
    await operator.page.reload();
    const hostedPair = await expectDirect(operator.page, 'Operator');
    expect(routes).toEqual(['LAN', 'LAN', 'hosted']);
    expect((await member.locator('[title]').getAttribute('title')) === memberPin).toBe(true);
    await expect(invite).toContainText('1/2');
    await operator.page.unroute(bridgeOffer);
    await operator.page.reload();
    await expectDirect(operator.page, 'Operator');
    expect(routes).toEqual(['LAN', 'LAN', 'hosted', 'LAN']);
    expect((await member.locator('[title]').getAttribute('title')) === memberPin).toBe(true);
    await expect(invite).toContainText('1/2');

    step('open the bridge-served app and use the same key offline');
    let offlineRoutes: string[] = [];
    const offline = await openApp(browser, `${bridge}/?remote=1`, false, undefined, mobile, async (context) => {
      contexts.push(context);
      await setupContext(context, [bridge]);
      offlineRoutes = observeRoutes(context);
      await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
    });
    expect(await offline.page.evaluate(() => crossOriginIsolated)).toBe(true);
    await enterInvite(offline.page, key);
    await expectDirect(offline.page, 'Operator', true);
    expect(offlineRoutes).toEqual(['LAN']);
    await expect(invite).toContainText('2/2');

    step('revoke both live admissions and refuse saved reconnect');
    const revoked = panel.waitForResponse((response) => new URL(response.url()).pathname === rpc('receiver_revoke') && response.ok());
    await invite.getByRole('button', { name: 'Revoke invite Acceptance Operator' }).click();
    await Promise.all([revoked, ...[operator.page, offline.page].map((page) =>
      expect(page.getByRole('alert')).toContainText('This device no longer has access.'))]);
    await operator.page.getByRole('button', { name: 'Reconnect to Acceptance Operator' }).click();
    await expect(operator.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
    expect(routes).toEqual(['LAN', 'LAN', 'hosted', 'LAN', 'LAN']);
    await operator.page.route(bridgeOffer, (route) => route.abort('addressunreachable'));
    const refused = operator.page.waitForResponse((response) => new URL(response.url()).pathname === rpc('receiver_open_attempt'));
    await operator.page.getByRole('button', { name: 'Reconnect to Acceptance Operator' }).click();
    const response = await refused;
    expect(response.ok() && await response.json() === null, 'revoked mailbox refuses saved access before an offer').toBe(true);
    console.log(`Selected direct candidate types: LAN=${lanPair.join('/')}, hosted=${hostedPair.join('/')}, offline=host/host`);
  } catch {
    // Playwright call logs can include bearer invites and typed fields. Report only the failing stage.
    failed = true;
  } finally {
    try {
      if (host) {
        for (const name of ['Acceptance Operator', 'Acceptance Owner']) {
          const revoke = host.getByRole('button', { name: `Revoke invite ${name}`, exact: true });
          if (await revoke.isVisible()) {
            const receipt = host.waitForResponse((response) => new URL(response.url()).pathname === rpc('receiver_revoke') && response.ok(), { timeout: 8000 });
            await Promise.all([receipt, revoke.click(), expect(revoke).toBeHidden()]);
          }
        }
      }
    } catch { cleanupFailed = true; }
    try {
      if (host && registration) {
        const removed = await host.evaluate(async ({ api, expectedName, owner, publishableKey }) => {
          async function call(name: string, body: object) {
            const response = await fetch(`${api}/rest/v1/rpc/remote_host_${name}`, {
              method: 'POST', headers: { apikey: publishableKey, 'Content-Type': 'application/json' },
              body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) throw new Error('Fixture cleanup RPC failed.');
            return response.json();
          }
          const receiver = await call('receiver', owner);
          if (receiver === null) return true;
          if (receiver.name !== expectedName || receiver.host_key !== owner.public_key || typeof receiver.id !== 'string') return false;
          if (await call('remove', { receiver: receiver.id, owner_credential: owner.owner_credential }) !== true) return false;
          return await call('receiver', owner) === null;
        }, { api, expectedName: receiverName, owner: registration, publishableKey });
        cleanupFailed ||= !removed;
      }
    } catch { cleanupFailed = true; }
    await Promise.allSettled(contexts.map((context) => context.close()));
    await backend?.close();
  }
  if (cleanupFailed) throw new Error(`Fixture cleanup failed for ${receiverName}${failed ? ` after failure at: ${stage}` : ''}.`);
  if (failed) throw new Error(`Unified invite acceptance failed at: ${stage} (run ${receiverName}).`);
  console.log('Disposable fixture registration removed.');
});
