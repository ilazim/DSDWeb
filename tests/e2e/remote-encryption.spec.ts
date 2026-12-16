// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mockRadioWorker } from './fake-radio';
import { openApp, openShare, pair } from './remote-helpers';

// The span fixture holds three encrypted calls made with a key that make-wavs.mjs generated for this run (never printed or stored):
// talkgroup 100 uses key id 7, talkgroup 101 key id 8 and talkgroup 102 key id 20. The host's keyring holds key id 7 only, so
// 100 is decrypted ("green") and 101 and 102 have no key ("red").
const key = () => {
  const value = process.env.DSDWEB_E2E_AES_KEY;
  if (!value || !/^[0-9a-f]{64}$/.test(value)) throw new Error('The encrypted span fixture was not generated.');
  return value;
};

async function shot(page: Page, name: string) {
  const shots = process.env.DSDWEB_SHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${test.info().project.name}-encryption-${name}.png`) });
}

async function fits(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const main = page.locator('.mobile-content');
  if (await main.count()) expect(await main.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(width);
}

async function addKeyring(host: Page, hex: string) {
  await host.getByRole('tab', { name: 'Keys' }).click();
  await host.getByLabel('Profile name').fill('E2E keyring');
  await host.getByLabel('Key kind').selectOption('hex-keyring');
  const row = host.getByRole('table', { name: 'Key rows' }).locator('tbody tr').first();
  const cells = ['7', ...hex.match(/.{16}/g)!];
  for (const [column, cell] of cells.entries()) await row.locator('input').nth(column).fill(cell);
  await host.getByRole('button', { name: 'Save' }).click();
  await expect(host.getByRole('row', { name: 'E2E keyring' })).toBeVisible();
  await host.getByLabel('Use E2E keyring').check();
}

async function addRole(host: Page, name: string, ticked: string[]) {
  await openShare(host);
  await host.getByRole('button', { name: 'New role' }).click();
  const editor = host.getByRole('form', { name: 'Role editor' });
  await editor.getByLabel('Role name').fill(name);
  for (const label of ticked) await editor.getByLabel(label, { exact: true }).check();
  await editor.getByRole('button', { name: 'Save role' }).click();
  await expect(host.getByText('Role saved.')).toBeVisible();
}

const flags = (page: Page) => page.locator('.enc-flag');
const tgRow = (page: Page, tg: number) => page.getByRole('table', { name: 'Calls' }).getByRole('row').filter({ hasText: `TG ${tg}` });

test('encrypted calls: a quiet line, Encryption metadata, green and red per call, and no audio without a key', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const url = String(info.config.metadata.previewURL);
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } as const;
  const hex = key();
  // The desktop clients are full apps (their Remote tab shows the Calls table); `?remote=1` is the phone layout.
  const [host, quiet, desk, audioOnly, quietPhone, deskPhone] = await Promise.all([
    openApp(browser, url), openApp(browser, url, true), openApp(browser, url, true),
    openApp(browser, `${url}/?remote=1`, true), openApp(browser, `${url}/?remote=1`, false, undefined, phone),
    openApp(browser, `${url}/?remote=1`, false, undefined, phone)]);
  const page = host.page;
  try {
    // Record what each audio-only client is told is audible.
    await audioOnly.page.evaluate(() => {
      const audible: unknown[] = [];
      Object.assign(window, { heard: audible });
      const create = RTCPeerConnection.prototype.createDataChannel;
      RTCPeerConnection.prototype.createDataChannel = function (...args) {
        const channel = create.apply(this, args);
        channel.addEventListener('message', ({ data }) => {
          if (typeof data === 'string' && JSON.parse(data).type === 'audible') audible.push(...JSON.parse(data).calls);
        });
        return channel;
      };
    });
    await page.addInitScript(() => {
      const device = { productName: 'Fake RTL-SDR', serialNumber: 'enc-fixture', vendorId: 0x0bda, productId: 0x2838 };
      const usb = Object.assign(new EventTarget(), { getDevices: async () => [device], requestDevice: async () => device });
      Object.defineProperty(navigator, 'usb', { value: usb });
      localStorage.setItem('dsdweb.rtl-settings', JSON.stringify({ frequencyHz: 600_000_000, ppm: 0, sampleRate: 1_152_000 }));
    });
    await mockRadioWorker(page);
    await page.route('**/fixture-span.cu8', (route) => route.fulfill({ path: resolve('build/test-results/wav/enc-dmr-span-long.cu8'),
      headers: { 'x-fixture-loop': '1', 'Cross-Origin-Resource-Policy': 'same-origin' } }));
    await page.reload();

    await addKeyring(page, hex);
    await addRole(page, 'Encryption desk', ['Live view', 'Encryption metadata', 'Listen', 'Decrypted audio']);
    await addRole(page, 'Audio only decrypted', ['Listen', 'Decrypted audio']);
    await pair(page, quiet.page, 'Listener', 'Quiet listener');
    await pair(page, desk.page, 'Encryption desk', 'Desk');
    await pair(page, audioOnly.page, 'Audio only decrypted', 'Audio only');
    await pair(page, quietPhone.page, 'Listener', 'Quiet phone');
    await pair(page, deskPhone.page, 'Encryption desk', 'Desk phone');
    for (const client of [desk.page, audioOnly.page, deskPhone.page]) {
      const enable = client.getByRole('button', { name: 'Enable audio' });
      if (await enable.isVisible()) await enable.click();
    }

    await page.getByRole('tab', { name: 'Channel maps' }).click();
    await page.getByLabel('Import channel map CSV').setInputFiles({ name: 'fixture.csv', mimeType: 'text/csv',
      buffer: Buffer.from('channel_number,frequency_hz,name,mode\n3,600150000,A,dmr\n5,600400000,B,dmr\n') });
    await expect(page.getByText('Saved fixture.csv in this browser.')).toBeVisible();
    await page.getByRole('tab', { name: 'Monitor' }).click();
    await page.getByLabel('Input source').selectOption('rtl-sdr');
    await page.getByLabel('Decode mode').selectOption('dmr');
    await page.getByLabel('Simultaneous trunking').check();
    // The host mutes encrypted audio by default, which keeps even a keyed call red. Turn that off, as an owner sharing it would.
    const mute = page.getByRole('button', { name: 'Mute encrypted audio' });
    await expect(mute).toHaveAttribute('aria-pressed', 'true');
    await mute.click();
    await expect(mute).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button', { name: 'Connect' }).click();

    // A role without Encryption metadata sees one calm line and no call, name, radio, algorithm or key id.
    const line = quiet.page.locator('.enc-status[data-active="true"]');
    await expect(line).toContainText(/encrypted calls? in progress/i, { timeout: 30_000 });
    await expect(quiet.page.locator('.enc-status').first().locator('[role="alert"]')).toHaveCount(0);
    await expect(flags(quiet.page)).toHaveCount(0);
    await expect(quiet.page.getByRole('table', { name: 'Calls' }).getByText(/TG 10[012]/)).toHaveCount(0);
    expect(await quiet.page.locator('body').innerText()).not.toMatch(/Algorithm|Key ID|Decrypted/);

    // A holder sees a normal row per call, tagged: green only for the call whose key id the keyring holds.
    await expect(tgRow(desk.page, 100).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'true', { timeout: 30_000 });
    await expect(tgRow(desk.page, 100).locator('.enc-flag')).toContainText('Decrypted');
    await expect(tgRow(desk.page, 101).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'false', { timeout: 30_000 });
    await expect(tgRow(desk.page, 101).locator('.enc-flag')).toContainText('Encrypted · not decrypted');
    await expect(tgRow(desk.page, 102).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'false', { timeout: 30_000 });
    await expect(tgRow(desk.page, 100).locator('.enc-detail')).toContainText('Algorithm 0x25 · Key ID 7');
    await expect(tgRow(desk.page, 101).locator('.enc-detail')).toContainText('Key ID 8');
    await expect(tgRow(desk.page, 102).locator('.enc-detail')).toContainText('Key ID 20');
    await shot(desk.page, 'desktop-desk');
    await shot(quiet.page, 'desktop-quiet');

    // The quiet line and the flag are text, icon and colour: the icon is present, and red is dashed where green is solid.
    expect(await tgRow(desk.page, 100).locator('.enc-flag svg').count()).toBe(1);
    expect(await tgRow(desk.page, 101).locator('.enc-flag').evaluate((node) => getComputedStyle(node).borderStyle)).toBe('dashed');
    expect(await tgRow(desk.page, 100).locator('.enc-flag').evaluate((node) => getComputedStyle(node).borderStyle)).toBe('solid');

    // Red means no audio for anyone: the audio-only holder is told only about the keyed call, as encrypted and decrypted.
    await expect.poll(() => audioOnly.page.evaluate(() => (window as unknown as { heard: { tg_id: number }[] }).heard.map((entry) => entry.tg_id)), { timeout: 30_000 })
      .toContain(100);
    const heard = await audioOnly.page.evaluate(() => (window as unknown as { heard: Record<string, unknown>[] }).heard);
    for (const entry of heard) {
      expect(entry.tg_id).toBe(100);
      expect(entry).toMatchObject({ enc: true, decrypted: true });
      expect(Object.keys(entry).filter((name) => /src|alg|kid|key|enc_/.test(name))).toEqual([]);
    }
    expect(await audioOnly.page.locator('body').innerText()).not.toMatch(/TG 10[12]|Algorithm|Key ID|Radio ID/);

    // Phones: the quiet line alone, and the full call with algorithm and key id in secondary text.
    // Match the talkgroup number exactly: a radio ID such as 1001 also contains "100".
    const card = (tg: number) => deskPhone.page.getByRole('region', { name: 'Current calls' }).getByRole('article')
      .filter({ has: deskPhone.page.locator('dl > div:first-child strong', { hasText: new RegExp(`^${tg}$`) }) });
    await expect(card(100).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'true', { timeout: 30_000 });
    await expect(card(101).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'false');
    await expect(card(101).locator('.enc-detail')).toContainText('Key ID 8');
    await expect(quietPhone.page.locator('.enc-status[data-active="true"]')).toContainText(/encrypted calls? in progress/i);
    await expect(quietPhone.page.getByRole('region', { name: 'Current calls' }).getByRole('article')).toHaveCount(0);
    expect(await quietPhone.page.locator('body').innerText()).not.toMatch(/Algorithm|Key ID|Decrypted/);

    for (const [client, name] of [[deskPhone.page, 'desk'], [quietPhone.page, 'quiet']] as const) {
      for (const width of [320, 360, 390, 820]) {
        await client.setViewportSize({ width, height: width === 820 ? 900 : 780 });
        await fits(client, width);
        await shot(client, `${name}-${width}`);
      }
      // 200% text, as the existing mobile spec models it, and 200% pinch zoom.
      await client.setViewportSize({ width: 320, height: 720 });
      const larger = await client.addStyleTag({ content: 'html { font-size: 150% !important; }' });
      await fits(client, 320);
      await shot(client, `${name}-320-large-text`);
      await larger.evaluate((style) => style.parentNode?.removeChild(style));
      await client.setViewportSize({ width: 390, height: 844 });
      const zoom = await client.context().newCDPSession(client);
      await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
      await expect.poll(() => client.evaluate(() => visualViewport?.scale)).toBe(2);
      await shot(client, `${name}-pinch-200`);
      await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      await zoom.detach();
    }

    // Green and red keep WCAG AA contrast (4.5:1 for this small text) against the page in every theme.
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((value) => { const s = value / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const theme of ['dark', 'amber', 'red', 'oled', 'oled-red', 'light']) {
      await desk.page.evaluate((name) => document.documentElement.setAttribute('data-theme', name), theme);
      const colours = await desk.page.evaluate(() => {
        const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 4).map(Number);
        // The background behind a flag is the first opaque one among its ancestors.
        const behind = (element: Element) => {
          for (let node: Element | null = element; node; node = node.parentElement) {
            const [r, g, b, a = 1] = parse(getComputedStyle(node).backgroundColor);
            if (a > 0.99) return [r, g, b];
          }
          return [0, 0, 0];
        };
        const flag = (state: string) => document.querySelector(`.enc-flag[data-decrypted="${state}"]`)!;
        return Object.fromEntries((['true', 'false'] as const).map((state) => [state === 'true' ? 'green' : 'red',
          { colour: parse(getComputedStyle(flag(state)).color).slice(0, 3), background: behind(flag(state)) }]));
      });
      for (const state of ['green', 'red'] as const) {
        const [light, dark] = [luminance(colours[state].colour), luminance(colours[state].background)].sort((a, b) => b - a);
        expect((light + 0.05) / (dark + 0.05), `${theme} ${state} ${JSON.stringify(colours[state])}`).toBeGreaterThanOrEqual(4.5);
      }
      await shot(desk.page, `theme-${theme}`);
    }
    await desk.page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Toggling the line moves nothing below it: compare the heading under it while a call is on air and after the span stops.
    const below = quietPhone.page.getByRole('region', { name: 'Current calls' });
    const before = (await below.boundingBox())!;
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(quietPhone.page.locator('.enc-status[data-active="true"]')).toHaveCount(0, { timeout: 30_000 });
    const after = (await below.boundingBox())!;
    expect(after.y).toBe(before.y);
    expect(await quietPhone.page.locator('.enc-status').first().evaluate((node) => node.getBoundingClientRect().height)).toBeGreaterThan(0);
  } catch (error) {
    const state = await Promise.allSettled([page, quiet.page, desk.page, audioOnly.page, quietPhone.page, deskPhone.page]
      .map((browserPage) => browserPage.locator('body').innerText({ timeout: 1_000 })));
    await info.attach('State at failure', { body: JSON.stringify(state).replaceAll(hex, '[key]'), contentType: 'application/json' });
    throw error;
  } finally {
    await Promise.all([host, quiet, desk, audioOnly, quietPhone, deskPhone].map((app) => app.context.close()));
  }
});
