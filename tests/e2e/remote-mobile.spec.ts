// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openApp, openShare, pair, remoteTab, replay } from './remote-helpers';

const phoneOptions = {
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
} as const;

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

const callRegion = (page: Page) => page.getByRole('region', { name: 'Current calls' });
const tablist = (page: Page) => page.getByRole('tablist', { name: 'Remote client views' });

test('phone tabs keep Live focused on the receiver and put real Operator actions in Controls', async ({ browser }, info) => {
  test.setTimeout(90_000);
  const previewURL = String(info.config.metadata.previewURL);
  const [host, phone] = await Promise.all([openApp(browser, previewURL), openApp(browser, previewURL, false, undefined, phoneOptions)]);
  try {
    const client = phone.page;
    await expect(client.getByRole('main', { name: 'Remote client' })).toBeVisible();
    await expect(client.getByRole('tab', { name: /Monitor|Share/ })).toHaveCount(0);
    await expect(client.getByLabel('Input source')).toHaveCount(0);
    await expect(client.getByLabel('Color theme')).toBeVisible();
    await client.getByLabel('Color theme').selectOption('graphite');
    const longName = 'EmergencyCoordinationAndRegionalMutualAidDispatch';
    await host.page.getByRole('tab', { name: 'Talkgroups' }).click();
    await host.page.getByLabel('Import group list CSV').setInputFiles({ name: 'mobile.csv', mimeType: 'text/csv',
      buffer: Buffer.from(`id,mode,name\n1,A,${longName}\n`) });
    await expect(host.page.getByText('Saved mobile.csv in this browser.')).toBeVisible();
    await pair(host.page, client, 'Operator', 'Mobile operator', true);

    const current = callRegion(client);
    const receiver = client.getByRole('region', { name: 'Remote receiver' });
    const live = remoteTab(client, 'Live');
    const listen = remoteTab(client, 'Listen');
    const controlsTab = remoteTab(client, 'Controls');
    const historyTab = remoteTab(client, 'History');
    const signal = remoteTab(client, 'Signal');
    await expect(current.getByText('No current calls.')).toBeVisible();
    await expect(live).toHaveAttribute('aria-selected', 'true');
    await expect(controlsTab).toHaveCount(0);
    await expect(client.getByRole('slider', { name: 'Volume' })).toHaveCount(0);
    await expect(client.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
    await live.focus();
    await client.keyboard.press('End');
    await expect(listen).toBeFocused();
    await expect(listen).toHaveAttribute('aria-selected', 'true');
    await client.keyboard.press('Tab');
    await expect(client.getByRole('tabpanel', { name: 'Listen' })).toBeFocused();
    const picker = client.getByRole('region', { name: 'Receive preferences' });
    const receive = picker.getByLabel('Receive talkgroups');
    await receive.selectOption('only');
    const draft = picker.getByLabel('Talkgroup ID', { exact: true });
    await draft.fill('1');
    await live.click();
    await listen.click();
    await expect(draft).toHaveValue('1');
    await draft.press('Enter');
    await expect(picker.getByRole('button', { name: `Remove ${longName} (1)` })).toBeVisible();
    await picker.getByRole('button', { name: 'Apply receive preferences' }).click();
    const enable = client.getByRole('button', { name: 'Enable audio' });
    if (await enable.isVisible()) await enable.click();
    await live.click();

    // Keep recorded traffic flowing long enough to navigate and exercise the controls under load.
    const fixtures = resolve('third_party/dsd-neo/tests/fixtures/iq');
    const clip = readFileSync(join(fixtures, 'p25p1_c4fm_vc.iq'));
    const repeated = Buffer.concat(Array.from({ length: 6 }, () => clip));
    const sidecar = JSON.parse(readFileSync(join(fixtures, 'p25p1_c4fm_vc.iq.json'), 'utf8'));
    await host.page.getByRole('tab', { name: 'Monitor' }).click();
    await host.page.getByLabel('Input source').selectOption('iq');
    await host.page.getByLabel('I/Q sidecar').setInputFiles({ name: sidecar.data_file + '.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ ...sidecar, data_bytes: repeated.byteLength })) });
    await host.page.getByLabel('I/Q data').setInputFiles({ name: sidecar.data_file, mimeType: 'application/octet-stream', buffer: repeated });
    await host.page.getByLabel('Decode mode').selectOption('p25-phase1');
    await host.page.getByRole('button', { name: 'Start decode' }).click();
    await expect(host.page.getByRole('status')).toHaveText('Decoding');
    const call = current.getByRole('article', { name: 'Slot 1' });
    const talkgroup = call.locator('dl > div').filter({ hasText: 'Talkgroup' }).locator('strong');
    const radio = call.locator('dl > div').filter({ hasText: 'Transmitting radio' }).locator('strong');
    await expect(talkgroup).toHaveText('1');
    await expect(radio).toHaveText('1');
    await expect(call.getByRole('heading', { name: longName })).toBeVisible();
    await expect(tablist(client).getByRole('tab')).toHaveText(['Live', 'Signal', 'History', 'Controls', 'Listen']);
    await expect(client.getByRole('button', { name: /Skip|Lock out/ })).toHaveCount(0);
    const [statusBox, callBox, tabBox] = await Promise.all([receiver.boundingBox(), current.boundingBox(), tablist(client).boundingBox()]);
    expect(statusBox!.y + statusBox!.height).toBeLessThanOrEqual(callBox!.y);
    expect(callBox!.y).toBeLessThan(tabBox!.y);
    expect((await controlsTab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const heading = call.getByRole('heading', { name: longName });
    expect(await heading.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(await heading.evaluate((node) => node.clientWidth));
    await fitsPhone(client, 390);
    await screenshot(client, '390-operator-live');
    const zoom = await client.context().newCDPSession(client);
    await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
    await expect.poll(() => client.evaluate(() => visualViewport?.scale)).toBe(2);
    await expect(talkgroup).toHaveText('1');
    await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await zoom.detach();

    await controlsTab.click();
    const controls = client.getByRole('region', { name: 'Receiver controls' });
    await expect(controls.getByLabel('Frequency (MHz)')).toBeVisible();
    await expect(controls.getByRole('button', { name: 'Tune', exact: true })).toHaveCount(0);
    await expect(controls.getByText(/Start decoder|Stop decoder|Receiver lists|Record audio/)).toHaveCount(0);
    await controls.getByRole('button', { name: 'Take lock' }).click();
    await expect(controls.getByRole('button', { name: 'Release lock' })).toBeVisible();
    await controls.getByLabel('Frequency (MHz)').fill('853.212500');
    await expect(controls.getByRole('button', { name: 'Tune', exact: true })).toBeEnabled();
    await screenshot(client, '390-operator-controls');
    const trunking = controls.getByRole('button', { name: /^(Enable|Disable) trunking$/ }).first();
    await expect(trunking).toBeEnabled();
    const enabled = (await trunking.textContent()) === 'Enable trunking';
    await trunking.click();
    await expect(controls.getByText(`Trunking ${enabled ? 'on' : 'off'}.`)).toBeVisible();
    await expect(host.page.getByRole('status')).toHaveText('Replay complete', { timeout: 35_000 });
    await expect(live).toHaveAttribute('aria-selected', 'true');
    await expect(current.getByText('No current calls.')).toBeVisible();
    await expect(controlsTab).toHaveCount(0);

    await listen.click();
    await expect(receive).toHaveValue('only');
    await client.getByLabel('Color theme').selectOption('light');
    await expect(client.locator('html')).toHaveAttribute('data-theme', 'light');
    await client.setViewportSize({ width: 320, height: 720 });
    const largerText = await client.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    await fitsPhone(client, 320);
    await receive.scrollIntoViewIfNeeded();
    await expect(receive).toBeInViewport();
    expect((await receive.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await largerText.evaluate((style) => style.parentNode?.removeChild(style));
    await client.setViewportSize({ width: 390, height: 844 });
    await live.click();
    await screenshot(client, '390-waiting-light');
    await signal.click();
    await expect(client.getByRole('img', { name: 'Spectrum' })).toBeVisible();
    await client.getByRole('button', { name: 'Waterfall', exact: true }).click();
    await expect(client.getByRole('img', { name: 'Waterfall' })).toBeVisible();
    await expect(client.getByRole('img', { name: 'Spectrum' })).toHaveCount(0);
    await historyTab.click();
    await expect(client.getByRole('button', { name: 'Load history' })).toBeVisible();
    await expect(client.getByRole('button', { name: 'Load latest recordings' })).toBeVisible();
    const decoderLoads = await client.evaluate(() => performance.getEntriesByType('resource')
      .filter(({ name }) => /\/engine\/dsd-neo\.(mjs|wasm)$/.test(new URL(name).pathname)).map(({ name }) => name));
    expect(decoderLoads).toEqual([]);
  } finally {
    await Promise.all([host.context.close(), phone.context.close()]);
  }
});

test('a connected phone drops unavailable tabs on role changes and hides audio for a Monitor', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, phone] = await Promise.all([openApp(browser, url), openApp(browser, url, false, undefined, phoneOptions)]);
  try {
    const client = phone.page;
    await client.getByLabel('Color theme').selectOption('graphite');
    await pair(host.page, client, 'Listener', 'Role change phone');
    await expect(tablist(client).getByRole('tab')).toHaveText(['Live', 'Listen']);
    await expect(client.getByRole('img')).toHaveCount(0);
    await remoteTab(client, 'Listen').click();
    await expect(client.getByRole('slider', { name: 'Volume' })).toBeVisible();
    await expect(client.getByRole('region', { name: 'Receive preferences' })).toBeVisible();
    await expect(client.getByRole('region', { name: 'Receiver controls' })).toHaveCount(0);
    await expect(client.getByRole('button', { name: /Tune|trunking|Record audio|Load history|Take lock/ })).toHaveCount(0);
    await screenshot(client, '390-listener-listen');
    await remoteTab(client, 'Live').click();
    await replay(host.page, 'p25p1_c4fm_vc');
    await expect(callRegion(client).getByRole('article').first()).toBeVisible();
    await screenshot(client, '390-listener-live');

    await openShare(host.page);
    const role = host.page.getByLabel('Role of Role change phone');
    await role.selectOption({ label: 'Operator' });
    await expect(client.getByLabel('Connection')).toHaveText('Operator');
    await remoteTab(client, 'History').click();
    await client.getByRole('button', { name: 'Load history' }).focus();
    await expect(client.getByRole('button', { name: 'Load history' })).toBeFocused();
    await role.selectOption({ label: 'Listener' });
    await expect(tablist(client).getByRole('tab')).toHaveText(['Live', 'Listen']);
    await expect(remoteTab(client, 'Live')).toHaveAttribute('aria-selected', 'true');
    await expect(remoteTab(client, 'Live')).toBeFocused();
    await expect(client.getByRole('button', { name: /Load history|Load latest recordings/ })).toHaveCount(0);

    await remoteTab(client, 'Listen').click();
    await client.getByLabel('Bandwidth').selectOption('audio');
    await remoteTab(client, 'Live').click();
    await expect(client.getByRole('region', { name: 'Currently audible' })).toBeVisible();
    await screenshot(client, '390-listener-audio-only');
    await role.selectOption({ label: 'Monitor' });
    await expect(tablist(client).getByRole('tab')).toHaveText(['Live', 'Signal', 'Listen']);
    await remoteTab(client, 'Listen').click();
    await expect(client.getByRole('slider', { name: 'Volume' })).toHaveCount(0);
    await expect(client.getByLabel('Talkgroup audio mode')).toHaveCount(0);
    await expect(client.getByRole('button', { name: 'Enable audio' })).toHaveCount(0);
    await expect(client.getByRole('button', { name: 'Disconnect' })).toBeVisible();
    await expect(client.getByLabel('Bandwidth')).toHaveValue('full');
    await client.getByLabel('Bandwidth').selectOption('low');
    await expect(remoteTab(client, 'Signal')).toHaveCount(0);
    await expect(remoteTab(client, 'Listen')).toHaveAttribute('aria-selected', 'true');
    await client.getByLabel('Bandwidth').selectOption('full');
    await expect(remoteTab(client, 'Signal')).toBeVisible();
    await expect(remoteTab(client, 'Listen')).toHaveAttribute('aria-selected', 'true');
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
