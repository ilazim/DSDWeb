// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mockRadioWorker } from './fake-radio';
import { openApp, openShare, pair, remoteTab } from './remote-helpers';

// The span fixture holds two encrypted calls made with a key that make-wavs.mjs generated for this run (never printed or stored):
// talkgroup 100 uses key id 7 and talkgroup 101 key id 8, plus a clear call on talkgroup 102. The host's keyring holds key id 7
// only, so 100 is decrypted ("green") and 101 has no key ("red"). `audio.decrypted` lets a role hear 100 but never names it:
// only a role with Encryption metadata sees identifiers of an encrypted call.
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
  const [host, quiet, desk, hears, audioOnly, quietPhone, deskPhone] = await Promise.all([
    openApp(browser, url), openApp(browser, url, true), openApp(browser, url, true), openApp(browser, url, true),
    openApp(browser, `${url}/?remote=1`, true), openApp(browser, `${url}/?remote=1`, false, undefined, phone),
    openApp(browser, `${url}/?remote=1`, false, undefined, phone)]);
  const page = host.page;
  try {
    // Record every `call` and `audible` frame the host sends each client, raw, to prove what is and is not on the wire.
    for (const client of [hears.page, audioOnly.page]) {
      await client.evaluate(() => {
        const frames: unknown[] = [];
        Object.assign(window, { wire: frames });
        const create = RTCPeerConnection.prototype.createDataChannel;
        RTCPeerConnection.prototype.createDataChannel = function (...args) {
          const channel = create.apply(this, args);
          channel.addEventListener('message', ({ data }) => {
            if (typeof data !== 'string') return;
            const message = JSON.parse(data);
            if (message.type === 'audible' || (message.type === 'live' && message.topic === 'call')) frames.push(message);
          });
          return channel;
        };
      });
    }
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
    await addRole(page, 'Hears decrypted', ['Live view', 'Listen', 'Decrypted audio']);
    await pair(page, quiet.page, 'Listener', 'Quiet listener');
    await pair(page, desk.page, 'Encryption desk', 'Desk');
    await pair(page, hears.page, 'Hears decrypted', 'Hears');
    await pair(page, audioOnly.page, 'Audio only decrypted', 'Audio only');
    await pair(page, quietPhone.page, 'Listener', 'Quiet phone');
    await pair(page, deskPhone.page, 'Encryption desk', 'Desk phone');
    for (const client of [desk.page, hears.page, audioOnly.page, deskPhone.page]) {
      const listen = remoteTab(client, 'Listen');
      if (await listen.isVisible()) await listen.click();
      const enable = client.getByRole('button', { name: 'Enable audio' });
      if (await enable.isVisible()) await enable.click();
      const live = remoteTab(client, 'Live');
      if (await live.isVisible()) await live.click();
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
    await expect(tgRow(quiet.page, 102)).toHaveCount(1); // the concurrent clear call is shown exactly as before
    await expect(quiet.page.getByRole('table', { name: 'Calls' }).getByText(/TG 10[01]\b/)).toHaveCount(0);
    expect(await quiet.page.locator('body').innerText()).not.toMatch(/Algorithm|Key ID|Decrypted/);

    // A holder sees a normal row per call, tagged: green only for the call whose key id the keyring holds.
    await expect(tgRow(desk.page, 100).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'true', { timeout: 30_000 });
    await expect(tgRow(desk.page, 100).locator('.enc-flag')).toContainText('Decrypted');
    await expect(tgRow(desk.page, 101).locator('.enc-flag')).toHaveAttribute('data-decrypted', 'false', { timeout: 30_000 });
    await expect(tgRow(desk.page, 101).locator('.enc-flag')).toContainText('Encrypted · not decrypted');
    await expect(tgRow(desk.page, 102)).toHaveCount(1, { timeout: 30_000 });
    await expect(tgRow(desk.page, 102).locator('.enc-flag')).toHaveCount(0); // the clear call has no flag
    await expect(tgRow(desk.page, 100).locator('.enc-detail')).toContainText('Algorithm 0x25 · Key ID 7');
    await expect(tgRow(desk.page, 101).locator('.enc-detail')).toContainText('Key ID 8');
    await shot(desk.page, 'desktop-desk');
    await shot(quiet.page, 'desktop-quiet');

    // The quiet line and the flag are text, icon and colour: the icon is present, and red is dashed where green is solid.
    expect(await tgRow(desk.page, 100).locator('.enc-flag svg').count()).toBe(1);
    expect(await tgRow(desk.page, 101).locator('.enc-flag').evaluate((node) => getComputedStyle(node).borderStyle)).toBe('dashed');
    expect(await tgRow(desk.page, 100).locator('.enc-flag').evaluate((node) => getComputedStyle(node).borderStyle)).toBe('solid');

    // A role with Decrypted audio but no Encryption metadata hears the keyed call and is given a green anonymous indicator, but
    // nothing on the wire or the page names the encrypted calls (talkgroup, slot, call id, radio, algorithm, key id), in the
    // live view and in audio-only mode, while the concurrent clear call is labelled as before.
    type Wire = { type: string; topic?: string; data?: { slots?: Record<string, unknown>[]; encrypted?: number; decrypted?: number };
      calls?: Record<string, unknown>[]; encrypted?: number }[];
    const wire = (client: Page) => client.evaluate(() => (window as unknown as { wire: Wire }).wire);
    const identifies = /enc_alg|enc_kid|algid|"kid"|"enc":true|"decrypted":(true|false)\b.*"tg_id"/;
    for (const [client, name] of [[hears.page, 'live view'], [audioOnly.page, 'audio-only role']] as const) {
      await expect.poll(async () => (await wire(client)).some((frame) => frame.type === 'audible' && frame.encrypted === 1), { timeout: 30_000, message: name }).toBe(true);
      const frames = await wire(client);
      for (const frame of frames) {
        const slots = frame.data?.slots ?? frame.calls ?? [];
        // Only the clear call is ever named; no encrypted slot or audible entry exists, so no stable identifier of one can.
        for (const entry of slots) expect(entry, name).toMatchObject({ tg_id: 102 });
        // The clear call keeps its normal fields (src_id, enc: false); what must never appear is anything encryption-specific.
        for (const entry of slots) {
          expect(Object.keys(entry).filter((field) => /alg|kid|key|enc_|decrypted|encrypted/.test(field)), name).toEqual([]);
          expect(entry.enc ?? false, name).toBe(false);
        }
        expect(JSON.stringify(frame), name).not.toMatch(identifies);
        expect(JSON.stringify(slots), name).not.toMatch(/"tg_id":10[01]\b/);
      }
    }
    await expect.poll(async () => (await wire(hears.page)).some((frame) => frame.type === 'live' && frame.data?.encrypted === 2 && frame.data.decrypted === 1), { timeout: 30_000 }).toBe(true);
    const hearsText = await hears.page.locator('body').innerText();
    expect(hearsText).not.toMatch(/TG 10[01]\b|Algorithm|Key ID|Radio ID 1001|Radio ID 1002/);
    await expect(tgRow(hears.page, 102)).toHaveCount(1);
    await expect(hears.page.locator('.enc-status .enc-flag[data-decrypted="true"]')).toBeVisible({ timeout: 30_000 });
    await expect(tgRow(hears.page, 100)).toHaveCount(0);
    expect(await audioOnly.page.locator('body').innerText()).not.toMatch(/TG 10[01]\b|Algorithm|Key ID|Radio ID/);
    // The audio itself still works for both (the host reports an audible keyed call).
    for (const client of [hears.page, audioOnly.page]) expect((await wire(client)).some((frame) => frame.type === 'audible' && (frame.encrypted ?? 0) > 0)).toBe(true);

    // The same live-view role in Audio-only bandwidth mode: no call frames flow, so the anonymous audible count carries the
    // green indicator, and still nothing names the encrypted call. Priority playback would play only the clear call at times,
    // so mix both together to keep the keyed call audible.
    const picker = hears.page.getByRole('region', { name: 'Talkgroups' });
    await picker.getByLabel('Talkgroup audio mode').selectOption('mix');
    await picker.getByRole('button', { name: 'Apply receive preferences' }).click();
    await expect(picker.getByText('Receive preferences applied.')).toBeVisible();
    await hears.page.getByRole('group', { name: 'Bandwidth' }).getByRole('button', { name: 'Audio only' }).click();
    const sentBefore = (await wire(hears.page)).length;
    await expect(hears.page.locator('.enc-status .enc-flag[data-decrypted="true"]')).toBeVisible({ timeout: 30_000 });
    await expect(tgRow(hears.page, 102)).toHaveCount(0);
    const audioModeFrames = (await wire(hears.page)).slice(sentBefore);
    expect(audioModeFrames.some((frame) => frame.type === 'live')).toBe(false);
    expect(JSON.stringify(audioModeFrames)).not.toMatch(/"tg_id":10[01]\b|enc_|algid/);
    expect(await hears.page.locator('body').innerText()).not.toMatch(/TG 10[01]\b|Algorithm|Key ID|Radio ID/);
    await shot(hears.page, 'desktop-hears-audio-mode');
    await hears.page.getByRole('group', { name: 'Bandwidth' }).getByRole('button', { name: 'Full' }).click();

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
      // The capture loops, with a gap between passes: measure while both a green and a red call are on screen.
      const measure = () => desk.page.evaluate(() => {
        const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 4).map(Number);
        // The background behind a flag is the first opaque one among its ancestors.
        const behind = (element: Element) => {
          for (let node: Element | null = element; node; node = node.parentElement) {
            const [r, g, b, a = 1] = parse(getComputedStyle(node).backgroundColor);
            if (a > 0.99) return [r, g, b];
          }
          return [0, 0, 0];
        };
        const green = document.querySelector('.remote-calls .enc-flag[data-decrypted="true"]');
        const red = document.querySelector('.remote-calls .enc-flag[data-decrypted="false"]');
        // Both are on screen only while the looping capture is mid-pass; null means try again.
        if (!green || !red) return null;
        return Object.fromEntries([['green', green], ['red', red]].map(([name, flag]) =>
          [name as string, { colour: parse(getComputedStyle(flag as Element).color).slice(0, 3), background: behind(flag as Element) }]));
      });
      type Colours = Record<'green' | 'red', { colour: number[]; background: number[] }>;
      const box: { value?: Colours } = {};
      await expect.poll(async () => { box.value = (await measure()) as Colours | undefined ?? undefined; return box.value !== undefined; }, { timeout: 30_000, intervals: [100] }).toBe(true);
      const colours = box.value!;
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
