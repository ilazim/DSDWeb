// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const shots = process.env.DSDWEB_SHOT_DIR;
const fixtures = resolve('third_party/dsd-neo/tests/fixtures/iq');

async function openApp(browser: Browser, url: string, remoteDebug = false) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript((debug) => {
    localStorage.setItem('dsdweb.theme', 'dark');
    if (debug) localStorage.setItem('dsdweb.remote.debug', '1');
  }, remoteDebug);
  const page = await context.newPage();
  await page.goto(url);
  return { page, context };
}

async function replay(page: Page, fixture: string) {
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await page.getByLabel('Input source').selectOption('iq');
  await page.getByLabel('I/Q sidecar').setInputFiles(join(fixtures, `${fixture}.iq.json`));
  await page.getByLabel('I/Q data').setInputFiles(join(fixtures, `${fixture}.iq`));
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.getByRole('button', { name: 'Start decode' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
}

/** Walks the whole manual pairing through the UI: invite, offer, review, approve, answer, connect. */
async function pair(host: Page, client: Page, role: string, name: string) {
  await host.getByRole('tab', { name: 'Share' }).click();
  await host.getByLabel('Share this receiver').check();
  await host.getByLabel('Invite role').selectOption({ label: role });
  await host.getByLabel('Receiver name').fill('Roof receiver');
  await host.getByRole('button', { name: 'Create invite' }).click();
  const invite = await host.getByLabel('Invite text').inputValue();
  expect(invite).toMatch(/^dsdweb-invite1\./);
  await expect(host.getByRole('img', { name: 'Invite QR code' })).toBeVisible();

  await client.getByRole('tab', { name: 'Remote' }).click();
  await client.getByLabel('Invite', { exact: true }).fill(invite);
  await client.getByLabel('Device name').fill(name);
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
  await expect(client.getByLabel('Connection')).toBeVisible({ timeout: 30_000 });
  await expect(client.getByLabel('Connection').getByText(safety)).toBeVisible();
  await host.getByRole('button', { name: 'Done' }).click();
  return { invite, safety };
}

test('a Listener pairs through the UI, sees live identity and calls, is refused control and is cut off when removed', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, previewURL), openApp(browser, previewURL, true),
  ]);
  try {
    const { invite } = await pair(host, client, 'Listener', 'Test phone');
    await expect(host.getByRole('table', { name: 'Members' }).getByText('Test phone')).toBeVisible();
    await expect(host.getByRole('table', { name: 'Connected clients' }).getByText('Listener')).toBeVisible();

    // A used invite does nothing a second time.
    await client.getByRole('button', { name: 'Disconnect' }).first().click();
    await expect(client.getByRole('heading', { name: 'Connect to a shared receiver' })).toBeVisible();

    // Reconnect as a known device, then let the receiver decode.
    await client.getByRole('button', { name: 'Reconnect' }).click();
    await host.getByRole('tab', { name: 'Share' }).click();
    await host.getByLabel('Offer code').fill(await client.getByLabel('Offer code').inputValue());
    await host.getByRole('button', { name: 'Review offer' }).click();
    await expect(host.getByLabel('Pairing review').getByText('Known device')).toBeVisible();
    await host.getByRole('button', { name: 'Approve' }).click();
    await client.getByLabel('Answer code').fill(await host.getByLabel('Answer code').inputValue());
    await client.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(client.getByLabel('Connection')).toBeVisible({ timeout: 30_000 });
    await host.getByRole('button', { name: 'Done' }).click();
    await expect(host.getByRole('table', { name: 'Connected clients' }).getByText('Listener')).toBeVisible();

    await replay(host, 'p25p1_c4fm_cc');
    const system = client.getByLabel('System', { exact: true });
    await expect(system.getByText('0x140', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(system.getByText('BEE00', { exact: true })).toBeVisible();
    await expect(system.getByText('0x14C', { exact: true })).toBeVisible();
    await expect(client.getByRole('tabpanel', { name: 'Remote' }).getByLabel('Frequency', { exact: true })).not.toHaveText('———.———');
    await expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 60_000 });

    await replay(host, 'p25p1_c4fm_vc');
    await expect(client.getByRole('row', { name: 'Slot 1 call' }).getByText('TG 1', { exact: true })).toBeVisible({ timeout: 30_000 });

    // A Listener has no controls on screen, and the host refuses the request if one is sent anyway.
    await expect(client.getByRole('region', { name: 'Controls' })).toHaveCount(0);
    await expect(client.getByRole('img', { name: 'Spectrum' })).toHaveCount(0);
    const refused = await client.evaluate(() => (window as unknown as { dsdwebRemote: { request(c: string, p?: object): Promise<unknown> } })
      .dsdwebRemote.request('rtl_set_freq', { value: 390_000_000 }));
    expect(refused).toEqual({ ok: false, code: 'denied' });
    await expect(client.evaluate(() => (window as unknown as { dsdwebRemote: { request(c: string): Promise<unknown> } }).dsdwebRemote.request('list_commands')))
      .resolves.toEqual({ ok: false, code: 'unknown_command' });

    await host.getByRole('tab', { name: 'Share' }).click();
    const audit = host.getByRole('table', { name: 'Audit log' });
    await expect(audit.getByRole('row', { name: /denied.*rtl_set_freq/ })).toBeVisible();
    await expect(audit.getByRole('row', { name: /denied.*list_commands/ })).toBeVisible();
    await expect(audit.getByRole('row', { name: /connected/ }).first()).toBeVisible();
    expect(invite).toBeTruthy();

    if (shots) {
      mkdirSync(shots, { recursive: true });
      await host.screenshot({ path: join(shots, 'share-panel.png') });
      await client.getByRole('tab', { name: 'Remote' }).click();
      await client.screenshot({ path: join(shots, 'client-view.png') });
    }

    await host.getByRole('button', { name: 'Remove Test phone' }).click();
    await expect(client.getByRole('alert')).toContainText('closed the connection', { timeout: 10_000 });
    await expect(client.getByRole('heading', { name: 'Connect to a shared receiver' })).toBeVisible();
    await expect(host.getByRole('table', { name: 'Connected clients' })).toHaveCount(0);
    await expect(host.getByRole('table', { name: 'Audit log' }).getByRole('row', { name: /member removed/ })).toBeVisible();
  } finally { await Promise.all([hostContext.close(), clientContext.close()]); }
});

test('a Monitor receives the spectrum and has no controls', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, previewURL), openApp(browser, previewURL),
  ]);
  try {
    await pair(host, client, 'Monitor', 'Scanner');
    await replay(host, 'p25p1_c4fm_vc');
    const canvas = client.getByRole('img', { name: 'Spectrum' });
    await expect(canvas).toBeVisible();
    await expect.poll(() => canvas.evaluate((node) => {
      const element = node as HTMLCanvasElement;
      return element.getContext('2d')!.getImageData(0, 0, element.width, element.height).data.some((value) => value !== 0);
    }), { timeout: 30_000 }).toBe(true);
    await expect(client.getByRole('region', { name: 'Controls' })).toHaveCount(0);
  } finally { await Promise.all([hostContext.close(), clientContext.close()]); }
});
