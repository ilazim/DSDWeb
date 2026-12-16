// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openApp, pair, remoteControls, replay } from './remote-helpers';

async function screenshot(page: Page, name: string) {
  const shots = process.env.DSDWEB_SHOT_DIR;
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, `${test.info().project.name}-mobile-${name}.png`) });
  }
}

async function fitsPhone(page: Page, width: number) {
  expect(await page.locator('.mobile-content').evaluate((main) => main.scrollWidth)).toBeLessThanOrEqual(width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

const fontSize = (element: Locator) => element.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));

test('a mobile browser opens the remote client and an Operator retains receiver controls', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const host = await openApp(browser, previewURL);
  const phone = await openApp(browser, previewURL, false, undefined, {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  });
  try {
    const client = phone.page;
    await expect(client.getByRole('main', { name: 'Remote client' })).toBeVisible();
    await expect(client.getByRole('tab', { name: /Monitor|Share/ })).toHaveCount(0);
    await expect(client.getByLabel('Input source')).toHaveCount(0);
    await expect(client.getByLabel('Color theme')).toBeVisible();
    await screenshot(client, '390-connect');
    const longName = 'EmergencyCoordinationAndRegionalMutualAidDispatch';
    await host.page.getByRole('tab', { name: 'Talkgroups' }).click();
    await host.page.getByLabel('Import group list CSV').setInputFiles({ name: 'mobile.csv', mimeType: 'text/csv',
      buffer: Buffer.from(`id,mode,name\n1,A,${longName}\n`) });
    await expect(host.page.getByText('Saved mobile.csv in this browser.')).toBeVisible();
    await pair(host.page, client, 'Operator', 'Mobile operator', true);

    const summary = remoteControls(client);
    const disclosure = client.locator('details').filter({ has: summary });
    const currentCalls = client.getByRole('region', { name: 'Current calls' });
    const receiver = client.getByRole('region', { name: 'Remote receiver' });
    await expect(currentCalls.getByText('No current calls.')).toBeVisible();
    await expect(disclosure).not.toHaveAttribute('open');
    await expect(client.getByRole('slider', { name: 'Volume', exact: true })).toBeHidden();
    await summary.focus();
    await client.keyboard.press('Enter');
    await expect(disclosure).toHaveAttribute('open', '');
    const picker = client.getByRole('region', { name: 'Talkgroups' });
    await picker.getByLabel('Receive talkgroups').selectOption('only');
    const draft = picker.getByLabel('Talkgroup ID', { exact: true });
    await draft.fill('1');
    await summary.focus();
    await client.keyboard.press('Space');
    await expect(disclosure).not.toHaveAttribute('open');
    await client.keyboard.press('Tab');
    await expect(client.locator('summary').filter({ hasText: /^Signal and events$/ })).toBeFocused();
    const enable = client.getByRole('button', { name: 'Enable audio' });
    if (await enable.isVisible()) await enable.click();

    await replay(host.page, 'p25p1_c4fm_vc');
    const call = currentCalls.getByRole('article', { name: 'Slot 1' });
    const talkgroup = call.locator('dl > div').filter({ hasText: 'Talkgroup' }).locator('strong');
    const radio = call.locator('dl > div').filter({ hasText: 'Radio ID' }).locator('strong');
    await expect(talkgroup).toHaveText('1');
    await expect(radio).toHaveText('1');
    const name = call.getByText(longName, { exact: true });
    await expect(name).toBeVisible();
    expect(await fontSize(talkgroup)).toBeGreaterThan(await fontSize(receiver.getByLabel('Frequency', { exact: true })));
    expect(await fontSize(radio)).toBe(await fontSize(talkgroup));
    const [statusBox, callBox, controlsBox] = await Promise.all([receiver.boundingBox(), currentCalls.boundingBox(), summary.boundingBox()]);
    expect(statusBox!.y + statusBox!.height).toBeLessThan(callBox!.y);
    expect(callBox!.y + callBox!.height).toBeLessThan(controlsBox!.y);
    await fitsPhone(client, 390);
    await screenshot(client, '390-active');
    if (process.env.DSDWEB_SHOT_DIR) await currentCalls.evaluate((section) => section.scrollIntoView({ block: 'start' }));
    const zoom = await client.context().newCDPSession(client);
    await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await expect.poll(() => client.evaluate(() => visualViewport?.scale)).toBe(2);
    await expect(talkgroup).toHaveText('1');
    await expect(radio).toHaveText('1');
    await screenshot(client, '390-pinch-200');
    await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await zoom.detach();
    await client.setViewportSize({ width: 360, height: 844 });
    await fitsPhone(client, 360);
    expect(await name.evaluate((label) => label.scrollWidth)).toBeLessThanOrEqual(await name.evaluate((label) => label.clientWidth));
    await screenshot(client, '360-active');

    await summary.click();
    await expect(draft).toHaveValue('1');
    await draft.press('Enter');
    await expect(picker.getByRole('button', { name: `Remove ${longName} (1)` })).toBeVisible();
    await fitsPhone(client, 360);
    const controls = client.getByRole('region', { name: 'Receiver controls' });
    await expect(controls.getByLabel('Frequency (MHz)')).toBeVisible();
    await expect(host.page.getByRole('status')).toHaveText('Replay complete');
    await expect(currentCalls.getByText('No current calls.')).toBeVisible();
    await replay(host.page, 'p25p1_c4fm_vc');
    await controls.getByRole('button', { name: 'Disable trunking' }).click();
    await expect(controls.getByText('Trunking off.')).toBeVisible();
    await screenshot(client, '360-receiver-controls');
    const label = picker.getByLabel('Receive talkgroups');
    const normalFont = await fontSize(label);
    await client.setViewportSize({ width: 820, height: 900 });
    expect(await fontSize(label)).toBeGreaterThan(normalFont);
    await fitsPhone(client, 820);
    await label.scrollIntoViewIfNeeded();
    await screenshot(client, '820-tablet');
    await client.setViewportSize({ width: 320, height: 720 });
    // Model 200% of the browser's normal default text size without applying CSS zoom to the app.
    const largerText = await client.addStyleTag({ content: 'html { font-size: 150% !important; }' });
    expect(await fontSize(label)).toBeGreaterThanOrEqual(normalFont * 1.9);
    await fitsPhone(client, 320);
    expect(await label.evaluate((field: HTMLSelectElement) => {
      const style = getComputedStyle(field);
      const context = document.createElement('canvas').getContext('2d')!;
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const textWidth = context.measureText(field.selectedOptions[0].text).width;
      const available = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return available - textWidth;
    })).toBeGreaterThanOrEqual(20); // Leave room for the native dropdown arrow.
    await label.focus();
    await expect(label).toBeFocused();
    await expect(label).toBeInViewport();
    await screenshot(client, '320-large-text');
    await largerText.evaluate((style) => style.parentNode?.removeChild(style));
    await client.setViewportSize({ width: 360, height: 844 });
    await picker.getByLabel('Receive talkgroups').scrollIntoViewIfNeeded();
    await screenshot(client, '360-talkgroup-controls');
    await client.getByLabel('Color theme').selectOption('light');
    await expect(client.locator('html')).toHaveAttribute('data-theme', 'light');
    await summary.click();
    await expect(currentCalls.getByText('No current calls.')).toBeVisible();
    await client.locator('summary').filter({ hasText: /^Signal and events$/ }).click();
    await expect(client.getByRole('img', { name: 'Spectrum' })).toBeVisible();
    await fitsPhone(client, 360);
    await screenshot(client, '360-light-signal');
    await client.locator('summary').filter({ hasText: /^Signal and events$/ }).click();
    await client.locator('summary').filter({ hasText: /^History and recordings$/ }).click();
    await expect(client.getByRole('button', { name: 'Load history' })).toBeVisible();
    await expect(client.getByRole('button', { name: 'Load latest recordings' })).toBeVisible();
    const decoderLoads = await client.evaluate(() => performance.getEntriesByType('resource')
      .filter(({ name }) => /\/engine\/dsd-neo\.(mjs|wasm)$/.test(new URL(name).pathname)).map(({ name }) => name));
    expect(decoderLoads).toEqual([]);
  } finally {
    await Promise.all([host.context.close(), phone.context.close()]);
  }
});

test('the explicit remote link works on a desktop browser without mounting a host', async ({ page }, info) => {
  await page.goto(`${String(info.config.metadata.previewURL)}/?remote=1`);
  await expect(page.getByRole('main', { name: 'Remote client' })).toBeVisible();
  await expect(page.getByLabel('Invite key or link')).toBeVisible();
  await expect(page.getByLabel('Offer code')).toHaveCount(0);
  await expect(page.getByLabel('Answer code')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Monitor' })).toHaveCount(0);
});
