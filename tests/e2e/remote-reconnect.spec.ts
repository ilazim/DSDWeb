// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { enterInvite, expectConnected, forceTransportFailure, openApp, openShare, pair, pairReceiverInvite, remoteTab, setupLan } from './remote-helpers';
import { hostedTestBackend } from './remote-hosted-backend';
import { qrModules } from '../../apps/web/src/qr-code';

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

const signalNetwork = (page: Page, online: boolean) => page.evaluate((online) => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: online });
  window.dispatchEvent(new Event(online ? 'online' : 'offline'));
}, online);

async function serveFixtureApp(context: BrowserContext, origin: string, preview: string) {
  await context.route(`${origin}/**`, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: `${preview}${pathname}${search}` }) });
  });
}

function captureCopiedLink(context: BrowserContext) {
  return context.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { value: async (text: string) => {
      (window as Window & { testCopiedLink?: string }).testCopiedLink = text;
    } });
  });
}

async function expectSharedLink(host: Page, base: string, key: string) {
  const expected = `${base}#join=${key}`;
  await host.getByRole('button', { name: 'Copy link', exact: true }).click();
  const copied = await host.evaluate(() => (window as Window & { testCopiedLink?: string }).testCopiedLink);
  // Compare the displayed symbol against an encoding of the independent expected URL.
  const qr = qrModules(expected)!;
  const path = qr.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x + 3} ${y + 3}h1v1h-1z`] : [])).join('');
  expect(copied === expected, `Copied link should target ${base} with the issued key`).toBe(true);
  const displayed = await host.getByRole('img', { name: 'Invite QR code' }).locator('path').getAttribute('d');
  expect(displayed === path, `QR should encode the copied ${base} link`).toBe(true);
  return copied!;
}

test('a bridge-served app shares public hosted links and retains LAN-only entry', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses isolated local mailboxes.');
  const preview = String(info.config.metadata.previewURL);
  const bridge = 'https://receiver.lan.test';
  const web = 'https://dsdweb-app.test';
  const backend = await hostedTestBackend();
  const host = await openApp(browser, bridge, false, undefined, undefined, async (context) => {
    await backend.intercept(context);
    await serveFixtureApp(context, bridge, preview);
    await captureCopiedLink(context);
  });
  const guest = await browser.newContext();
  const offline = await browser.newContext();
  try {
    await backend.intercept(guest);
    await serveFixtureApp(guest, web, preview);
    let unavailableLan = 0;
    await guest.route(`${bridge}/**`, (route) => {
      if (route.request().url().endsWith('/lan-pair/offer')) unavailableLan++;
      return route.abort('addressunreachable');
    });
    await offline.route('**/*', (route) => route.request().url().startsWith(`${bridge}/`) ? route.fallback() : route.abort());
    await serveFixtureApp(offline, bridge, preview);
    await offline.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
    const local = await offline.newPage();
    await openShare(host.page);

    const create = host.page.getByRole('button', { name: 'Create invite', exact: true });
    const invite = host.page.getByLabel('Invite text');
    await setupLan(host.page, local, bridge);
    await host.page.getByLabel('Receiver name', { exact: true }).fill('Offline receiver');
    await create.click();
    const offlineKey = await invite.inputValue();
    const offlineLink = await expectSharedLink(host.page, `${bridge}/`, offlineKey);
    await local.goto(offlineLink);
    await expect(local.getByLabel('Connection')).toBeVisible({ timeout: 15_000 });
    await local.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await host.page.getByRole('button', { name: 'Register for internet sharing' }).click();
    await expect(host.page.getByText('Internet route ready.')).toBeVisible();
    await host.page.getByLabel('Receiver name', { exact: true }).fill('Dual receiver');
    await host.page.getByLabel('Invite uses').fill('2');
    await create.click();
    await expect.poll(async () => (await invite.inputValue()) !== offlineKey).toBe(true);
    const dualKey = await invite.inputValue();
    const link = await expectSharedLink(host.page, `${web}/`, dualKey);
    const remote = await guest.newPage();
    await remote.goto(link);
    await expect(remote.getByLabel('Connection')).toBeVisible({ timeout: 15_000 });
    expect(unavailableLan).toBe(1);
    await expect(remote).toHaveURL(`${web}/`);
    const dual = host.page.getByRole('table', { name: 'Open invites' }).getByRole('row', { name: /Dual receiver/ });
    await expect(dual).toContainText('1/2');

    // The cold offline browser has the bridge app and can paste the same key.
    await enterInvite(local, dualKey);
    await expect(local.getByLabel('Connection')).toBeVisible({ timeout: 15_000 });
    await expect(dual).toContainText('2/2');
    await host.page.getByRole('button', { name: 'Revoke invite Dual receiver' }).click();
    await expect(remote.getByRole('alert')).toContainText('This device no longer has access.');
    await expect(local.getByRole('alert')).toContainText('This device no longer has access.');
  } finally {
    await Promise.all([host.context.close(), guest.close(), offline.close()]);
    await backend.close();
  }
});

test('the receiver invite opens offline, remembers the same device after reload and stops on revocation', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses a local mailbox fixture');
  const url = String(info.config.metadata.previewURL);
  const offline = async (context: Awaited<ReturnType<typeof openApp>>['context']) => {
    await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }));
    await context.route('**/*', (route) => route.request().url().startsWith(url) ? route.fallback() : route.abort());
  };
  const [host, client] = await Promise.all([openApp(browser, url, false, undefined, undefined, offline),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, offline)]);
  try {
    const { invite } = await pairReceiverInvite(host.page, client.page, 'Receiver invite phone');
    const issued = host.page.getByRole('table', { name: 'Open invites' });
    await expect(issued).toContainText('1/1');
    await expect(client.page).not.toHaveURL(/#join=/);
    await client.page.reload();
    await expectConnected(client.page, host.page);
    await expect(issued).toContainText('1/1');
    await host.page.getByRole('button', { name: 'Revoke invite Roof receiver' }).click();
    await expect(client.page.getByRole('alert')).toContainText('This device no longer has access.');
    await client.page.getByRole('button', { name: 'Reconnect to Roof receiver' }).click();
    await expect(client.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
    await client.page.getByLabel('Invite key or link').fill(invite);
    await expect(client.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('an Owner phone can type a unified token and share an invite for the already-running receiver', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses isolated local mailboxes.');
  const url = String(info.config.metadata.previewURL);
  const backend = await hostedTestBackend();
  const phoneOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
  const [host, phone, guest] = await Promise.all([
    openApp(browser, url, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, phoneOptions, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, phoneOptions, backend.intercept),
  ]);
  try {
    await openShare(host.page);
    await host.page.getByLabel('Share this receiver').check();
    await host.page.getByRole('button', { name: 'Register for internet sharing' }).click();
    await expect(host.page.getByText('Internet route ready.')).toBeVisible();
    await host.page.getByLabel('Invite role').selectOption('owner');
    await host.page.getByLabel('Receiver name', { exact: true }).fill('Receiver owner phone');
    await host.page.getByRole('button', { name: 'Create invite', exact: true }).click();
    const token = await host.page.getByLabel('Invite text').inputValue();
    const entry = phone.page.getByLabel('Invite key or link');
    let attempts = 0;
    phone.context.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/remote_receiver_open_attempt')) attempts++;
    });
    await entry.fill(token.slice(0, -12));
    await expect(phone.page.getByRole('button', { name: 'Connect with invite' })).toBeHidden();
    // Leave a pause long enough for partial validation, then finish typing without a submit gesture.
    await phone.page.clock.install();
    await phone.page.clock.runFor(500);
    expect(attempts).toBe(0);
    await entry.press('End');
    await entry.pressSequentially(token.slice(-12));
    await expectConnected(phone.page, host.page);
    expect(attempts).toBe(1);
    await remoteTab(phone.page, 'Listen').click();
    await phone.page.getByText('Share an invite', { exact: true }).click();
    await phone.page.getByLabel('Invite receiver name').fill('Guest from phone');
    await expect(phone.page.getByLabel('Guest invite role').locator('option[value=owner]')).toHaveCount(0);
    await phone.page.getByRole('button', { name: 'Create receiver invite' }).click();
    const issued = await phone.page.getByLabel('Issued invite key').inputValue();
    await expect(phone.page.getByRole('img', { name: 'Issued invite QR code' })).toBeVisible();
    await enterInvite(guest.page, issued);
    await expectConnected(guest.page, host.page);
    await expect(guest.page.getByLabel('Connection')).toContainText('Listener');
    await remoteTab(guest.page, 'Listen').click();
    await expect(guest.page.getByText('Share an invite', { exact: true })).toHaveCount(0);
    const row = host.page.getByRole('row', { name: /Guest from phone/ });
    await expect(row).toContainText('1/1');
    await row.getByRole('button', { name: /Revoke/ }).click();
    await expect(guest.page.getByRole('alert')).toContainText('This device no longer has access.');
  } finally {
    await Promise.all([host.context.close(), phone.context.close(), guest.context.close()]);
    await backend.close();
  }
});

test('a unified invite uses LAN first, reconnects via hosted signaling and stops on denial and revoke', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses isolated local mailboxes.');
  const url = String(info.config.metadata.previewURL);
  const backend = await hostedTestBackend();
  const [host, client, copy] = await Promise.all([openApp(browser, url, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept)]);
  const lan = '/lan-pair/offer';
  const hostedOffer = '/rest/v1/rpc/remote_receiver_submit_offer';
  const paths: string[] = [];
  const copyAttempts: (boolean | 'TURN credentials')[] = [];
  let opens = 0;
  copy.context.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/remote_receiver_open_attempt')) copyAttempts.push(request.postDataJSON().use_relay);
    if (path.endsWith('/remote_receiver_guest_relay')) copyAttempts.push('TURN credentials');
  });
  client.context.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/remote_receiver_open_attempt')) opens++;
    if (path === lan || path === hostedOffer || path.endsWith('/remote_receiver_guest_relay')) paths.push(path);
  });
  const issued = host.page.getByRole('table', { name: 'Open invites' });
  try {
    await openShare(host.page);
    await setupLan(host.page, client.page);
    await host.page.getByRole('button', { name: 'Register for internet sharing' }).click();
    await expect(host.page.getByText('Internet route ready.')).toBeVisible();
    await host.page.getByLabel('Receiver name', { exact: true }).fill('Dual route');
    await host.page.getByLabel('Invite expiry').selectOption({ label: 'No expiry' });
    await host.page.getByLabel('Guest invite').check();
    await host.page.getByRole('button', { name: 'Create invite', exact: true }).click();
    const invite = await host.page.getByLabel('Invite text').inputValue();
    await expect(issued).toContainText('Local network and internet');
    await expect(issued).toContainText('No expiry');
    await expect(issued).toContainText(/guest \d+ min/);
    await client.page.getByLabel('Device name').fill('Dual device');
    await enterInvite(client.page, invite);
    await expectConnected(client.page, host.page);
    expect(paths).toEqual([lan]);
    await expect(issued).toContainText('1/1');
    const member = host.page.getByRole('table', { name: 'Members', exact: true }).getByRole('row', { name: /Dual device/ });
    await expect(member).toContainText('access until');
    const memberKey = await member.locator('[title]').getAttribute('title');

    await client.page.route('**/lan-pair/offer', (route) => route.abort('addressunreachable'));
    await client.page.reload();
    await expectConnected(client.page, host.page);
    expect(paths).toEqual([lan, lan, hostedOffer]);
    await expect(member.locator('[title]')).toHaveAttribute('title', memberKey!);
    await expect(issued).toContainText('1/1');
    await member.getByLabel('Role of Dual device').selectOption('monitor');
    await expect(client.page.getByLabel('Connection').getByText('Monitor', { exact: true })).toBeVisible();
    await copy.page.route('**/lan-pair/offer', (route) => route.abort('addressunreachable'));
    await enterInvite(copy.page, invite);
    await expect(copy.page.getByRole('alert')).toContainText('The receiver refused this invite or device.', { timeout: 15_000 });
    await expect(copy.page.getByLabel('Invite key or link')).toBeEnabled();
    expect(copyAttempts).toEqual([false]);
    await expect(issued).toContainText('1/1');

    await client.page.unroute('**/lan-pair/offer');
    await client.page.reload();
    await expectConnected(client.page, host.page);
    expect(paths).toEqual([lan, lan, hostedOffer, lan]);
    await expect(member.locator('[title]')).toHaveAttribute('title', memberKey!);
    await expect(client.page.getByLabel('Connection').getByText('Monitor', { exact: true })).toBeVisible();
    await expect(issued).toContainText('1/1');

    let cleanupCalls = 0;
    await host.page.route('**/rpc/remote_receiver_revoke', (route) => {
      cleanupCalls++;
      return cleanupCalls === 1 ? route.fulfill({ status: 503, json: { message: 'Fixture unavailable' } }) : route.fallback();
    });
    await host.page.getByRole('button', { name: 'Revoke invite Dual route' }).click();
    await expect(client.page.getByRole('alert')).toContainText('This device no longer has access.');
    await expect.poll(() => cleanupCalls).toBe(2);
    const beforeDeniedReconnect = opens;
    await client.page.getByRole('button', { name: 'Reconnect to Dual route' }).click();
    await expect(client.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
    expect(opens).toBe(beforeDeniedReconnect);
    expect(paths).toEqual([lan, lan, hostedOffer, lan, lan]);
  } finally {
    await Promise.all([host.context.close(), client.context.close(), copy.context.close()]);
    await backend.close();
  }
});

test('a hosted-only unified invite stays direct after an ICE failure on a relay-approved receiver', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses isolated local signaling and a simulated ICE failure.');
  const backend = await hostedTestBackend();
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([
    openApp(browser, url, false, undefined, undefined, async (context) => {
      await backend.intercept(context);
      await captureCopiedLink(context);
    }),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, async (context) => {
      await backend.intercept(context);
      await context.addInitScript(() => {
        const prototype = RTCPeerConnection.prototype;
        const apply = prototype.setRemoteDescription;
        prototype.setRemoteDescription = async function () {
          prototype.setRemoteDescription = apply;
          Object.defineProperty(this, 'connectionState', { configurable: true, value: 'failed' });
        };
      });
    }),
  ]);
  const sequence: (string | boolean)[] = [];
  client.context.on('request', (request) => {
    const rpc = new URL(request.url()).pathname.split('/').at(-1);
    if (rpc === 'remote_receiver_open_attempt') sequence.push(request.postDataJSON().use_relay);
    if (rpc === 'remote_receiver_guest_relay') sequence.push('guest relay');
  });
  try {
    await openShare(host.page);
    await host.page.getByLabel('Share this receiver').check();
    await host.page.getByRole('button', { name: 'Register for internet sharing' }).click();
    await expect(host.page.getByText('Internet route ready.')).toBeVisible();
    await backend.approveRelay('My receiver');
    await host.page.getByLabel('Receiver name', { exact: true }).fill('Hosted receiver');
    await host.page.getByRole('button', { name: 'Create invite', exact: true }).click();
    const key = await host.page.getByLabel('Invite text').inputValue();
    await expectSharedLink(host.page, 'https://dsdweb-app.test/', key);
    await enterInvite(client.page, key);
    await expect(client.page.getByRole('alert')).toContainText('The receiver answered, but the WebRTC connection failed.');
    await expect(client.page.getByLabel('Invite key or link')).toBeEnabled();
    expect(sequence).toEqual([false]);
    const config = (page: Page) => page.evaluate(() => (window as Window & { __peers?: RTCPeerConnection[] }).__peers
      ?.slice(-2).map((peer) => peer.getConfiguration().iceServers?.flatMap(({ urls }) => urls)));
    for (const { page } of [host, client]) {
      const urls = await config(page);
      expect(urls).toEqual([['stun:stun.cloudflare.com:3478']]);
    }
    await expect(host.page.getByRole('table', { name: 'Open invites' })).toContainText('1/1');
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
    await backend.close();
  }
});

test('issued hosted receiver access survives an issuer rollback and can still be revoked', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses isolated local mailboxes and the local rollback build.');
  test.setTimeout(90_000);
  const url = String(info.config.metadata.previewURL);
  const rollback = '/issuer-rollback/';
  // Build with the actual flag off. Serve below the same origin so the rollback retains IndexedDB and saved identity.
  await promisify(execFile)(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--base', rollback,
    '--outDir', `out/e2e${rollback}`, '--emptyOutDir'], {
    cwd: resolve('apps/web'), windowsHide: true,
    env: { ...process.env, VITE_DSDWEB_UNIFIED_INVITES: 'off', VITE_DSDWEB_INTERNET: 'on', VITE_DSDWEB_ACCOUNTS: 'off',
      VITE_SUPABASE_URL: 'https://dsdweb-rpc.test', VITE_SUPABASE_ANON_KEY: 'sb_publishable_local_e2e' },
  });

  const backend = await hostedTestBackend();
  const [host, client] = await Promise.all([
    openApp(browser, `${url}${rollback}`, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
  ]);
  const legacyIssuer = host.page.getByRole('button', { name: 'Create invite link', exact: true });
  const mailboxRequests: string[] = [];
  let registrationLookups = 0;
  host.context.on('request', (request) => {
    const rpc = new URL(request.url()).pathname.split('/').at(-1);
    if (rpc?.startsWith('remote_receiver_')) mailboxRequests.push(rpc);
    if (rpc === 'remote_host_receiver') registrationLookups++;
  });
  try {
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await host.page.getByLabel('Internet receiver name').fill('Rollback fixture');
    await host.page.getByRole('button', { name: 'Register this receiver' }).click();
    await host.page.getByLabel('Share this receiver').check();
    await expect(legacyIssuer).toBeEnabled();
    // A registered legacy-only host still performs just the legacy registration lookup after reload.
    registrationLookups = 0;
    await host.page.reload();
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await host.page.getByLabel('Share this receiver').check();
    await expect(legacyIssuer).toBeEnabled();
    await host.page.waitForResponse((response) => response.url().endsWith('/rpc/remote_host_take_offers'));
    expect(registrationLookups).toBe(1);
    expect(mailboxRequests).toEqual([]);

    await host.page.goto(url);
    await openShare(host.page);
    await host.page.getByLabel('Share this receiver').check();
    await expect(host.page.getByText('Internet route ready.')).toBeVisible();
    await host.page.getByLabel('Receiver name', { exact: true }).fill('Saved receiver');
    await host.page.getByRole('button', { name: 'Create invite', exact: true }).click();
    const key = await host.page.getByLabel('Invite text').inputValue();
    await client.page.getByLabel('Device name').fill('Saved device');
    await enterInvite(client.page, key);
    await expectConnected(client.page, host.page);
    const member = host.page.getByRole('table', { name: 'Members', exact: true }).getByRole('row', { name: /Saved device/ });
    const memberKey = await member.locator('[title]').getAttribute('title');
    await expect(host.page.getByRole('table', { name: 'Open invites' })).toContainText('1/1');
    await client.page.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await host.page.goto(`${url}${rollback}`);
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await host.page.getByLabel('Share this receiver').check();
    await expect(legacyIssuer).toBeEnabled();
    await client.page.goto(`${url}${rollback}?remote=1`);
    const reconnect = client.page.getByRole('button', { name: 'Reconnect to Saved receiver' });
    await expect(reconnect).toBeEnabled({ timeout: 15_000 });
    await reconnect.click();
    await expectConnected(client.page, host.page);
    await expect(member.locator('[title]')).toHaveAttribute('title', memberKey!);
    await expect(host.page.getByRole('table', { name: 'Open invites' })).toContainText('1/1');
    await expect(legacyIssuer).toBeVisible();

    let allowCleanup = false;
    await host.page.route('**/rpc/remote_receiver_revoke', (route) => allowCleanup ? route.fallback()
      : route.fulfill({ status: 503, json: { message: 'Fixture unavailable' } }));
    const revokeRpc = (url: string) => url.endsWith('/rpc/remote_receiver_revoke');
    const failedCleanup = host.page.waitForResponse((response) => response.status() === 503 && revokeRpc(response.url()));
    await host.page.getByRole('button', { name: 'Revoke invite Saved receiver' }).click();
    await expect(client.page.getByRole('alert')).toContainText('This device no longer has access.');
    await failedCleanup;
    await host.page.goto(`${url}${rollback}`);
    allowCleanup = true;
    mailboxRequests.length = 0;
    const cleanup = host.page.waitForResponse((response) => response.ok() && revokeRpc(response.url()));
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await cleanup;
    await host.page.getByLabel('Share this receiver').check();
    await expect(legacyIssuer).toBeEnabled();
    expect(mailboxRequests).toEqual(['remote_receiver_revoke']);
    await reconnect.click();
    await expect(client.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
    await backend.close();
  }
});

test('LAN reconnects after a dropped peer and reload; Forget, sharing off, and a ban stop it', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`)]);
  let offers = 0;
  let failOnce = false;
  let relayRequests = 0;
  client.context.on('request', (request) => { if (request.url().endsWith('/lan-pair/offer')) offers++; });
  for (const { context } of [host, client]) context.on('request', (request) => {
    if (request.url().endsWith('_relay_credentials')) relayRequests++;
  });
  try {
    const { invite } = await pair(host.page, client.page, 'Listener', 'LAN phone', false, 2);
    const issued = host.page.getByRole('table', { name: 'Open invites' });
    await expect(issued).toContainText('1/2');
    await expect.poll(() => offers).toBe(1);

    const route = '**/lan-pair/offer';
    await client.page.route(route, async (offer) => {
      if (!failOnce) { failOnce = true; await offer.abort('internetdisconnected'); }
      else await offer.fallback();
    });
    await client.page.evaluate(() => { Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }); });
    await forceTransportFailure(client.page);
    const retry = client.page.getByText(/Reconnecting to Roof receiver/);
    await expect(retry).toContainText('Attempt 2 of 4', { timeout: 15_000 });
    await expect(client.page.getByLabel('Connection')).toBeHidden();
    await expectConnected(client.page, host.page);
    expect(offers).toBe(3);
    await expect(issued).toContainText('1/2');
    await expect(host.page.getByRole('table', { name: 'Active clients' }).getByRole('row')).toHaveCount(2);

    await client.page.reload();
    await expectConnected(client.page, host.page);
    expect(offers).toBe(4);
    expect(await client.page.getByLabel('Connection').innerText()).toContain('Listener');

    await forceTransportFailure(client.page);
    await client.page.getByRole('button', { name: 'Forget', exact: true }).click();
    await client.page.reload();
    await expect(client.page.getByLabel('Invite key or link')).toBeEnabled();
    await expect(client.page.getByRole('button', { name: 'Reconnect to Roof receiver' })).toHaveCount(0);
    expect(offers).toBe(4);
    await client.page.getByLabel('Invite key or link').fill(invite);
    await client.page.getByRole('button', { name: 'Connect with invite' }).click();
    await expectConnected(client.page, host.page);
    await expect(issued).toContainText('1/2');

    await host.page.getByLabel('Share this receiver').uncheck();
    await expect(client.page.getByRole('alert')).toContainText('Sharing was turned off.');
    await host.page.getByLabel('Share this receiver').check();
    await client.page.reload();
    const reconnect = client.page.getByRole('button', { name: 'Reconnect to Roof receiver' });
    await expect(reconnect).toBeEnabled();
    expect(offers).toBe(5);
    await reconnect.click();
    await expectConnected(client.page, host.page);
    await host.page.getByRole('button', { name: 'Ban LAN phone' }).click();
    await expect(client.page.getByRole('alert')).toContainText('This device no longer has access.');
    await client.page.reload();
    await expect(reconnect).toBeEnabled();
    expect(offers).toBe(6);
    await reconnect.click();
    await expect(client.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
    expect(offers).toBe(7);
    await expect(issued).toContainText('1/2');
    expect(relayRequests).toBe(0);
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('a prolonged LAN outage slows retries across reload and resumes on a wake event', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`)]);
  let offers = 0;
  let responding = false;
  let releaseOffer!: () => void;
  const holdOffer = new Promise<void>((resolve) => { releaseOffer = resolve; });
  client.context.on('request', (request) => { if (request.url().endsWith('/lan-pair/offer')) offers++; });
  try {
    await pair(host.page, client.page, 'Listener', 'Waiting LAN phone', false, 2);
    await client.page.clock.install();
    await client.page.route('**/lan-pair/offer', async (route) => {
      if (!responding) await route.fulfill({ status: 503 });
      else { await holdOffer; await route.fallback(); }
    });
    await forceTransportFailure(client.page);
    const status = client.page.getByRole('status');
    for (const [delay, attempt] of [[1000, 2], [4000, 3], [12_000, 4], [24_000, 5]] as const) {
      await client.page.clock.fastForward(delay);
      await expect.poll(() => offers).toBe(attempt);
      await expect(status).toContainText(attempt < 5 ? `Attempt ${attempt} of 4` : 'Waiting to retry automatically.');
    }
    await expect(client.page.getByLabel('Connection')).toBeHidden();

    // The first slow retry happens without a wake event. Fast-forward only the client clock.
    await client.page.clock.fastForward(60_000);
    await expect.poll(() => offers).toBe(6);
    await expect(status).toContainText('Waiting to retry automatically.');
    await client.page.reload();
    await expect(status).toContainText('Waiting to retry automatically.');
    await client.page.evaluate(() => document.dispatchEvent(new Event('resume')));
    await client.page.clock.fastForward(10_000);
    expect(offers).toBe(6);

    responding = true;
    await client.page.clock.fastForward(20_000);
    await expect.poll(() => offers).toBe(7);
    await expect(status).toHaveText('Reconnecting to Roof receiver…');
    // Hold this attempt open while firing more wake events. There must still be one outstanding offer.
    await client.page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('resume'));
    });
    await client.page.clock.fastForward(5000);
    expect(offers).toBe(7);
    releaseOffer();
    await expectConnected(client.page, host.page);
    await expect(host.page.getByRole('table', { name: 'Open invites' })).toContainText('1/2');
  } finally {
    releaseOffer();
    await Promise.all([host.context.close(), client.context.close()]);
  }
});

test('a No expiry LAN invite stays parked for a very long wait and reconnects with no local expiry stop', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`)]);
  let offers = 0;
  let down = true;
  client.context.on('request', (request) => { if (request.url().endsWith('/lan-pair/offer')) offers++; });
  try {
    await openShare(host.page);
    await host.page.getByLabel('Invite expiry').selectOption({ label: 'No expiry' });
    await pair(host.page, client.page, 'Listener', 'No expiry LAN phone');
    await expect.poll(() => offers).toBe(1);
    await client.page.clock.install();
    await client.page.route('**/lan-pair/offer', async (route) => {
      if (down) await route.fulfill({ status: 503 });
      else await route.fallback();
    });
    await forceTransportFailure(client.page);
    for (const [delay, attempt] of [[1000, 2], [4000, 3], [12_000, 4], [24_000, 5]] as const) {
      await client.page.clock.fastForward(delay);
      await expect.poll(() => offers).toBe(attempt);
    }
    const status = client.page.getByRole('status');
    await expect(status).toContainText('Waiting to retry automatically.');
    await client.page.clock.fastForward(400 * 86_400_000);
    await expect.poll(() => offers).toBe(6);
    await expect(status).toContainText('Waiting to retry automatically.');
    await expect(client.page.getByRole('alert')).toHaveCount(0);
    expect(await client.page.evaluate(() => localStorage.getItem('dsdweb.remote.reconnect'))).toMatch(/^lan:/);

    down = false;
    await client.page.clock.fastForward(60_000);
    await expectConnected(client.page, host.page);
    await expect(client.page.getByLabel('Connection').getByText('Listener')).toBeVisible();
    await expect(client.page.getByRole('alert')).toHaveCount(0);
    expect(offers).toBe(7);
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('internet reconnect uses the same grant and stops after explicit Disconnect or revocation', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses local migrated PostgreSQL and controlled signaling faults.');
  test.setTimeout(90_000);
  const backend = await hostedTestBackend();
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([
    openApp(browser, `${url}/?legacy-share=1`, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
  ]);
  const name = 'Reconnect receiver';
  let claims = 0;
  let offers = 0;
  let clientRelayRequests = 0;
  let hostRelayRequests = 0;
  let failNext = false;
  client.context.on('request', (request) => {
    if (request.url().endsWith('/rpc/remote_claim_invite')) claims++;
    if (request.url().endsWith('/rpc/remote_send_invite_offer')) offers++;
    if (request.url().endsWith('/rpc/remote_invite_relay_credentials')) clientRelayRequests++;
  });
  host.context.on('request', (request) => {
    if (request.url().endsWith('/rpc/remote_host_relay_credentials')) hostRelayRequests++;
  });
  try {
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await host.page.getByLabel('Internet receiver name').fill(name);
    await host.page.getByRole('button', { name: 'Register this receiver' }).click();
    await host.page.getByLabel('Share this receiver').check();
    const create = host.page.getByRole('button', { name: 'Create invite link' });
    await expect(create).toBeEnabled({ timeout: 15_000 });
    await create.click();
    const link = await host.page.getByLabel('Invite link', { exact: true }).inputValue();
    await client.page.evaluate((hash) => { location.hash = hash; }, new URL(link).hash);
    await expectConnected(client.page, host.page);
    // The database has no relay configured. Both sides have still connected directly.
    expect(clientRelayRequests).toBe(1);
    expect(hostRelayRequests).toBe(1);

    // Older backends may not have the RPC and a deployed issuer can fail independently of signaling.
    await client.page.route('**/rpc/remote_invite_relay_credentials', (route) => route.fulfill({ status: 404 }));
    await host.page.route('**/rpc/remote_host_relay_credentials', (route) => route.fulfill({ status: 503 }));

    await client.page.route('**/rpc/remote_send_invite_offer', async (offer) => {
      if (failNext) { failNext = false; await offer.fulfill({ status: 503, json: { message: 'Test outage' } }); }
      else await offer.fallback();
    });
    failNext = true;
    await forceTransportFailure(client.page);
    await expect(client.page.getByText(/Reconnecting to Reconnect receiver/)).toContainText('Attempt 2 of 4', { timeout: 15_000 });
    await expectConnected(client.page, host.page);
    expect(claims).toBe(1);
    expect(offers).toBe(3);
    expect(clientRelayRequests).toBe(3);
    expect(hostRelayRequests).toBe(2);
    await expect(host.page.getByRole('table', { name: 'Internet invites' })).toContainText('1/1');
    const grant = host.page.getByRole('table', { name: 'Invite devices' }).getByRole('row').nth(1);
    await expect(grant).toContainText('Listener');

    await client.page.clock.install();
    await signalNetwork(client.page, false);
    await forceTransportFailure(client.page);
    const offline = client.page.getByText(`This device is offline. Waiting to reconnect to ${name}.`);
    await expect(offline).toBeVisible();
    await client.page.clock.fastForward(10 * 60_000);
    await expect(offline).toBeVisible();
    expect(offers).toBe(3);
    await client.context.addInitScript(() => { Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }); });
    await client.page.reload();
    await expect(offline).toBeVisible();
    expect(offers).toBe(3);
    await signalNetwork(client.page, true);
    await expectConnected(client.page, host.page);
    expect(offers).toBe(4);
    expect(claims).toBe(1);

    await forceTransportFailure(client.page);
    await client.page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    const disconnectCount = offers;
    await client.page.reload();
    const reconnect = client.page.getByRole('button', { name: `Reconnect to ${name}` });
    await expect(reconnect).toBeEnabled();
    await signalNetwork(client.page, true);
    expect(offers).toBe(disconnectCount);
    await reconnect.click();
    await expectConnected(client.page, host.page);

    await grant.getByRole('button', { name: /^Revoke invite device/ }).click();
    await expect(client.page.getByRole('alert')).toContainText('This device no longer has access.');
    await client.page.reload();
    await expect(reconnect).toBeEnabled();
    await signalNetwork(client.page, true);
    const revokeCount = offers;
    await reconnect.click();
    await expect(client.page.getByRole('alert')).toContainText('Invite access is unavailable');
    expect(offers).toBe(revokeCount + 1);
    expect(claims).toBe(1);

    await client.page.getByRole('button', { name: `Forget ${name}` }).click();
    await expect(reconnect).toHaveCount(0);
    await client.page.reload();
    await expect(client.page.getByLabel('Invite key or link')).toBeVisible();
    await expect(reconnect).toHaveCount(0);
    expect(offers).toBe(revokeCount + 1);
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
    await backend.close();
  }
});

test('a No expiry internet invite stays parked offline, never stops locally, and reconnects when online', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses local migrated PostgreSQL and an advanced client clock.');
  test.setTimeout(90_000);
  const backend = await hostedTestBackend();
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([
    openApp(browser, `${url}/?legacy-share=1`, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
  ]);
  const name = 'No expiry receiver';
  let claims = 0;
  let offers = 0;
  client.context.on('request', (request) => {
    if (request.url().endsWith('/rpc/remote_claim_invite')) claims++;
    if (request.url().endsWith('/rpc/remote_send_invite_offer')) offers++;
  });
  try {
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await host.page.getByLabel('Internet receiver name').fill(name);
    await host.page.getByRole('button', { name: 'Register this receiver' }).click();
    await host.page.getByLabel('Share this receiver').check();
    const create = host.page.getByRole('button', { name: 'Create invite link' });
    await expect(create).toBeEnabled({ timeout: 15_000 });
    await host.page.getByLabel('Invite expiry').selectOption({ label: 'No expiry' });
    await create.click();
    const link = await host.page.getByLabel('Invite link', { exact: true }).inputValue();
    const claimed = client.page.waitForResponse((response) => response.url().endsWith('/rpc/remote_claim_invite'));
    await client.page.evaluate((hash) => { location.hash = hash; }, new URL(link).hash);
    expect(await (await claimed).json()).toMatchObject({ expires_at: null });
    await expectConnected(client.page, host.page);

    await client.page.clock.install();
    await signalNetwork(client.page, false);
    await forceTransportFailure(client.page);
    const offline = client.page.getByText(`This device is offline. Waiting to reconnect to ${name}.`);
    await expect(offline).toBeVisible();
    // Advance the client wall clock while parked, then restore it before WebRTC reconnects.
    // Playwright's fastForward truncates large deltas and also advances timers relative to the host.
    const now = await client.page.evaluate(() => Date.now());
    await client.page.clock.setSystemTime(now + 400 * 86_400_000);
    await client.page.evaluate(() => document.dispatchEvent(new Event('resume')));
    await expect(offline).toBeVisible();
    await expect(client.page.getByRole('alert')).toHaveCount(0);
    expect(offers).toBe(1);

    await client.page.clock.setSystemTime(now);
    await signalNetwork(client.page, true);
    await expectConnected(client.page, host.page);
    expect(offers).toBe(2);
    expect(claims).toBe(1);
    await expect(host.page.getByRole('table', { name: 'Internet invites' })).toContainText('No expiry');

    await remoteTab(client.page, 'Listen').click();
    await client.page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(client.page.getByRole('button', { name: `Reconnect to ${name}` })).toBeEnabled();
    expect(offers).toBe(2);
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
    await backend.close();
  }
});

test('parked internet access stops locally at its effective expiry', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses local migrated PostgreSQL and an advanced client clock.');
  test.setTimeout(90_000);
  const backend = await hostedTestBackend();
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([
    openApp(browser, `${url}/?legacy-share=1`, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
  ]);
  const name = 'Expiring receiver';
  let offers = 0;
  client.context.on('request', (request) => { if (request.url().endsWith('/rpc/remote_send_invite_offer')) offers++; });
  try {
    // Install before claiming access, so the expiration timer is created on the virtual clock.
    await client.page.clock.install();
    await host.page.getByRole('tab', { name: 'Share' }).click();
    await host.page.getByLabel('Internet receiver name').fill(name);
    await host.page.getByRole('button', { name: 'Register this receiver' }).click();
    await host.page.getByLabel('Share this receiver').check();
    const create = host.page.getByRole('button', { name: 'Create invite link' });
    await expect(create).toBeEnabled({ timeout: 15_000 });
    await host.page.getByLabel('Guest invite').check();
    await host.page.getByLabel('Guest minutes').fill('1');
    await create.click();
    const link = await host.page.getByLabel('Invite link', { exact: true }).inputValue();
    const claimed = client.page.waitForResponse((response) => response.url().endsWith('/rpc/remote_claim_invite'));
    await client.page.evaluate((hash) => { location.hash = hash; }, new URL(link).hash);
    const { expires_at } = await (await claimed).json() as { expires_at: string };
    expect(Number.isFinite(Date.parse(expires_at))).toBe(true);
    await expectConnected(client.page, host.page);
    await signalNetwork(client.page, false);
    await forceTransportFailure(client.page);
    await expect(client.page.getByText(/This device is offline/)).toBeVisible();
    const remaining = Date.parse(expires_at) - await client.page.evaluate(() => Date.now());
    await client.page.clock.fastForward(remaining + 1000);
    await expect(client.page.getByRole('alert')).toContainText('Invite access has expired.');
    await expect(client.page.getByLabel('Connection')).toBeHidden();
    await expect(client.page.getByRole('button', { name: `Reconnect to ${name}` })).toBeDisabled();
    await signalNetwork(client.page, true);
    expect(offers).toBe(1);
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
    await backend.close();
  }
});
