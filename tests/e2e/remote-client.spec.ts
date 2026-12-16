// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, firefox, test, webkit, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openShare } from './remote-helpers';

const shots = process.env.DSDWEB_SHOT_DIR;
const fixtures = resolve('third_party/dsd-neo/tests/fixtures/iq');
type Debug = { level(): number; counts(): { live: number; spectrum: number }; record(): Promise<{ error: string; active: boolean }>;
  request(c: string, p?: object): Promise<unknown> };
const debug = (page: Page) => ({
  level: () => page.evaluate(() => (window as unknown as { dsdwebRemote: Debug }).dsdwebRemote.level()),
  counts: () => page.evaluate(() => (window as unknown as { dsdwebRemote: Debug }).dsdwebRemote.counts()),
  record: () => page.evaluate(() => (window as unknown as { dsdwebRemote: Debug }).dsdwebRemote.record()),
});

async function open(browser: Browser, url: string, width = 1280) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(() => { localStorage.setItem('dsdweb.theme', 'dark'); localStorage.setItem('dsdweb.remote.debug', '1'); });
  const page = await context.newPage();
  await page.goto(url);
  return { page, context };
}

async function pair(host: Page, client: Page, role: string, name: string, firstTime = true) {
  if (firstTime) {
    await openShare(host);
    await host.getByLabel('Share this receiver').check();
  }
  await host.getByLabel('Invite role').selectOption({ label: role });
  await host.getByLabel('Receiver name').fill('Roof receiver');
  await host.getByRole('button', { name: 'Create invite' }).click();
  const invite = await host.getByLabel('Invite text').inputValue();
  await client.getByRole('tab', { name: 'Remote' }).click();
  const offline = client.getByRole('button', { name: 'Pair without internet' });
  if (await offline.isVisible()) await offline.click();
  await client.getByLabel('Invite', { exact: true }).fill(invite);
  await client.getByLabel('Device name', { exact: true }).fill(name);
  await client.getByRole('button', { name: 'Create offer' }).click();
  await host.getByLabel('Offer code').fill(await client.getByLabel('Offer code').inputValue());
  await host.getByRole('button', { name: 'Review offer' }).click();
  await host.getByRole('button', { name: 'Approve' }).click();
  await client.getByLabel('Answer code').fill(await host.getByLabel('Answer code').inputValue());
  await client.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(client.getByLabel('Connection')).toBeVisible({ timeout: 30_000 });
  await host.getByRole('button', { name: 'Done' }).click();
}

async function replay(host: Page) {
  await host.getByRole('tab', { name: 'Monitor' }).click();
  await host.getByLabel('Input source').selectOption('iq');
  await host.getByLabel('I/Q sidecar').setInputFiles(join(fixtures, 'p25p1_c4fm_vc.iq.json'));
  await host.getByLabel('I/Q data').setInputFiles(join(fixtures, 'p25p1_c4fm_vc.iq'));
  await host.getByLabel('Decode mode').selectOption('p25-phase1');
  await host.getByRole('button', { name: 'Start decode' }).click();
  await expect(host.getByRole('status')).toHaveText('Decoding');
}

async function enableAudio(client: Page) {
  const enable = client.getByRole('button', { name: 'Enable audio' });
  if (await enable.isVisible().catch(() => false)) await enable.click();
}

async function maxLevel(client: Page, ms: number) {
  let max = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) { max = Math.max(max, await debug(client).level()); await client.waitForTimeout(100); }
  return max;
}

async function session(browser: Browser, role: string, clientBrowser: Browser = browser) {
  const previewURL = (test.info().config.metadata as { previewURL: string }).previewURL;
  const host = await open(browser, previewURL);
  let clientContext: BrowserContext | undefined;
  try {
    const client = await open(clientBrowser, previewURL);
    clientContext = client.context;
    await pair(host.page, client.page, role, 'Test client');
    return { host: host.page, client: client.page, close: () => Promise.all([host.context.close(), client.context.close()]) };
  } catch (error) {
    await Promise.all([host.context.close(), clientContext?.close()]);
    throw error;
  }
}

async function expectListenerReplay(host: Page, client: Page) {
  await enableAudio(client);
  await replay(host);
  await expect.poll(() => debug(client).level(), { timeout: 20_000, intervals: [100] }).toBeGreaterThan(0.01);
  await expect(client.getByRole('row', { name: 'Slot 1 call' })).toBeVisible({ timeout: 30_000 });
  await expect(client.getByLabel('Audio status').getByText(/packets/)).toBeVisible();
  await expect(client.getByRole('region', { name: 'History' })).toHaveCount(0);
  await expect(client.getByRole('region', { name: 'Controls' })).toHaveCount(0);
}

test('a Listener hears the call, sees calls, and has no history or controls', async ({ browser }) => {
  const { host, client, close } = await session(browser, 'Listener');
  try {
    await expectListenerReplay(host, client);
    await expect(client.getByRole('button', { name: 'Record audio' })).toHaveCount(0);
    // The host, not the screen, refuses recording-less roles and history.
    expect((await debug(client).record()).error).toBe('Your role cannot record audio.');
    await client.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => client.evaluate(() => window.innerWidth)).toBe(390);
    expect(await client.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await client.screenshot({ path: join(shots, 'listener-390.png'), fullPage: true });
      await client.setViewportSize({ width: 1280, height: 900 });
      await client.screenshot({ path: join(shots, 'listener-1280.png') });
    }
  } finally { await close(); }
});

test('an Operator sees controls, spectrum and history, and can switch to audio only', async ({ browser }) => {
  const { host, client, close } = await session(browser, 'Operator');
  try {
    await replay(host);
    await expect(client.getByRole('region', { name: 'Controls' })).toBeVisible();
    await expect(client.getByRole('img', { name: 'Spectrum' })).toBeVisible();
    await expect(client.getByRole('row', { name: 'Slot 1 call' })).toBeVisible({ timeout: 30_000 });
    await client.getByRole('button', { name: 'Load history' }).click();
    await expect(client.getByRole('button', { name: 'Load history' })).toHaveCount(0);
    await expect(client.getByRole('region', { name: 'History' })).toBeVisible();
    await expect(client.getByRole('region', { name: 'History' }).getByRole('alert')).toHaveCount(0);
    if (shots) await client.screenshot({ path: join(shots, 'operator-1280.png') });

    await expect.poll(async () => (await debug(client).counts()).spectrum).toBeGreaterThan(0);
    await client.getByRole('button', { name: 'Audio only' }).click();
    await expect(client.getByRole('img', { name: 'Spectrum' })).toHaveCount(0);
    await client.waitForTimeout(500);
    const before = await debug(client).counts();
    await client.waitForTimeout(3000);
    expect(await debug(client).counts()).toEqual(before);

  } finally { await close(); }
});

test('host radio names appear on a permitted call and its event history', async ({ browser }) => {
  const { host, client, close } = await session(browser, 'Operator');
  try {
    await replay(host);
    const clientCall = client.getByRole('row', { name: 'Slot 1 call' });
    await expect(clientCall).toBeVisible({ timeout: 30_000 });
    const source = (await clientCall.getByRole('cell').nth(3).textContent())?.trim();
    expect(source).toMatch(/^[1-9]\d*$/);
    await expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 30_000 });
    await host.getByRole('tab', { name: 'Share' }).click();
    const names = host.getByRole('region', { name: 'Radio names' });
    await expect(names.getByLabel('Radio name system')).toHaveValue(/P25 /);
    const csv = `id,name\n${source},Engine 21\n`;
    await names.getByLabel('Import source ID CSV').setInputFiles({ name: 'src.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(names.getByLabel('Radio names CSV')).toHaveValue(csv);
    await expect(clientCall.getByText('Engine 21', { exact: true })).toBeVisible();
    await client.getByRole('button', { name: 'Load history' }).click();
    await expect(client.getByRole('table', { name: 'History' }).getByText(/Engine 21/).first()).toBeVisible();
    await client.getByRole('button', { name: 'Audio only' }).click();
    await expect(client.getByText(/Engine 21/)).toHaveCount(0);
    await client.getByRole('button', { name: 'Full', exact: true }).click();
    await names.getByRole('button', { name: 'Clear radio names' }).click();
    await expect(clientCall.getByText('Engine 21', { exact: true })).toHaveCount(0);

    await names.getByLabel('Radio names CSV').fill(csv);
    await names.getByRole('button', { name: 'Save radio names' }).click();
    await expect(names.getByText('Saved radio names.')).toBeVisible();
    await host.reload();
    await host.getByRole('tab', { name: 'Share' }).click();
    await expect(names.getByLabel('Radio names CSV')).toHaveValue(csv);
  } finally { await close(); }
});

test('an Owner can record received audio, which is saved on the device', async ({ browser }) => {
  const { host, client, close } = await session(browser, 'Owner');
  try {
    await client.locator('body').click();
    await enableAudio(client);
    await client.getByRole('button', { name: 'Record audio' }).click();
    await replay(host);
    expect(await maxLevel(client, 20_000)).toBeGreaterThan(0.01);
    await client.getByRole('button', { name: /Stop recording/ }).click();
    await expect(client.getByText(/^Saved remote_.*\.wav on this device\.$/)).toBeVisible();
  } finally { await close(); }
});

for (const [name, clientType] of [['Firefox', firefox], ['WebKit', webkit]] as const) {
  test(`${name} client hears the call and sees calls as a Listener with no history or controls`, async ({ browser }, info) => {
    test.skip(info.project.name !== 'chromium', 'runs once');
    test.skip(clientType === webkit && process.platform !== 'darwin', 'Safari-like WebRTC and Web Audio coverage requires macOS WebKit');
    test.skip(!existsSync(clientType.executablePath()), `Playwright ${name} is not installed`);
    // Playwright inherits the host project's Chrome channel and capture flags by default.
    const clientBrowser = await clientType.launch({ channel: undefined, args: [] });
    try {
      const { host, client, close } = await session(browser, 'Listener', clientBrowser);
      try { await expectListenerReplay(host, client); }
      finally { await close(); }
    } finally { await clientBrowser.close(); }
  });
}
