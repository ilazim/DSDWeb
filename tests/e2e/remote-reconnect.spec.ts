// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { expectConnected, openApp, pair } from './remote-helpers';
import { hostedTestBackend } from './remote-hosted-backend';

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

const forceTransportFailure = (page: Page) => page.evaluate(() => {
  const peers = (window as Window & { __peers?: RTCPeerConnection[] }).__peers;
  const current = peers?.filter((peer) => peer.connectionState === 'connected').at(-1);
  if (!current) throw new Error('No connected peer');
  // Signal a client-side loss before the host sees the old peer close.
  Object.defineProperty(current, 'connectionState', { configurable: true, value: 'failed' });
  current.dispatchEvent(new Event('connectionstatechange'));
});

test('LAN reconnects after a dropped peer and reload; Forget, sharing off, and a ban stop it', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`)]);
  let offers = 0;
  let failOnce = false;
  client.context.on('request', (request) => { if (request.url().endsWith('/lan-pair/offer')) offers++; });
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
    await expect(host.page.getByRole('table', { name: 'Connected clients' }).getByRole('row')).toHaveCount(2);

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
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('internet reconnect uses the same grant and stops after explicit Disconnect or revocation', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses local migrated PostgreSQL and controlled signaling faults.');
  test.setTimeout(90_000);
  const backend = await hostedTestBackend();
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([
    openApp(browser, url, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
  ]);
  const name = 'Reconnect receiver';
  let claims = 0;
  let offers = 0;
  let failNext = false;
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
    await create.click();
    const link = await host.page.getByLabel('Invite link', { exact: true }).inputValue();
    await client.page.evaluate((hash) => { location.hash = hash; }, new URL(link).hash);
    await expectConnected(client.page, host.page);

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
    await expect(host.page.getByRole('table', { name: 'Internet invites' })).toContainText('1/1');
    const grant = host.page.getByRole('table', { name: 'Invite devices' }).getByRole('row').nth(1);
    await expect(grant).toContainText('Listener');

    await forceTransportFailure(client.page);
    await client.page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    const disconnectCount = offers;
    await client.page.reload();
    const reconnect = client.page.getByRole('button', { name: `Reconnect to ${name}` });
    await expect(reconnect).toBeEnabled();
    expect(offers).toBe(disconnectCount);
    await reconnect.click();
    await expectConnected(client.page, host.page);

    await grant.getByRole('button', { name: /^Revoke invite device/ }).click();
    await expect(client.page.getByRole('alert')).toContainText('This device no longer has access.');
    await client.page.reload();
    await expect(reconnect).toBeEnabled();
    const revokeCount = offers;
    await reconnect.click();
    await expect(client.page.getByRole('alert')).toContainText('Invite access is no longer available.');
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

test('saved internet access stops locally at its effective expiry', async ({ browser }, info) => {
  test.skip(process.env.DSDWEB_TEST_HOSTED === '1', 'Uses local migrated PostgreSQL and an advanced client clock.');
  test.setTimeout(90_000);
  const backend = await hostedTestBackend();
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([
    openApp(browser, url, false, undefined, undefined, backend.intercept),
    openApp(browser, `${url}/?remote=1`, false, undefined, undefined, backend.intercept),
  ]);
  const name = 'Expiring receiver';
  let offers = 0;
  client.context.on('request', (request) => { if (request.url().endsWith('/rpc/remote_send_invite_offer')) offers++; });
  try {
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
    await client.page.clock.setFixedTime(new Date(Date.parse(expires_at) + 1000));
    await client.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(client.page.getByRole('alert')).toContainText('Invite access has expired.');
    await expect(client.page.getByLabel('Connection')).toBeHidden();
    await expect(client.page.getByRole('button', { name: `Reconnect to ${name}` })).toBeDisabled();
    expect(offers).toBe(1);
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
    await backend.close();
  }
});
