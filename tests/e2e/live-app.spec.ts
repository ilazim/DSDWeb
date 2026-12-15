// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

test('app connects the fake microphone, decodes and releases the track on Stop', async ({ page }, info) => {
  await page.addInitScript(() => {
    const original = MediaStreamTrack.prototype.stop;
    MediaStreamTrack.prototype.stop = function () {
      if (this.kind === 'audio') document.documentElement.dataset.micStopped = 'yes';
      return original.call(this);
    };
  });
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByLabel('Input source').selectOption('microphone');
  await expect(page.getByLabel('Microphone device').locator('option').first()).toHaveText('System default');
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
  // The browser starts pumping the fake capture independently of the decoder handshake.
  await expect.poll(() => page.locator('meter').evaluate((meter: HTMLMeterElement) => meter.value),
    { timeout: 15_000, message: 'fake microphone delivers non-silent audio after startup' }).toBeGreaterThan(0);
  await expect(page.getByRole('row', { name: 'Slot 1 call' }).getByText('TG 1', { exact: true })).toBeVisible();
  await page.getByLabel('Invert polarity').check();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('status')).toHaveText('Stopped');
  await expect(page.locator('html')).toHaveAttribute('data-mic-stopped', 'yes');
});

test('app connects RTL-SDR, updates live controls and recovers on retune', async ({ page }, info) => {
  await page.addInitScript(() => {
    const device = { productName: 'Fake RTL-SDR', serialNumber: 'test', vendorId: 0x0bda, productId: 0x2838 };
    const usb = new EventTarget();
    Object.assign(usb, {
      getDevices: async () => [device],
      requestDevice: async () => {
        document.documentElement.dataset.usbRequested = 'yes';
        return device;
      },
    });
    Object.defineProperty(navigator, 'usb', { value: usb });
  });
  // Feed the existing fake USB runtime into the production app's radio worker entry point.
  const resolveWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const { build } = await import(new URL('./dist/node/index.js', pathToFileURL(resolveWeb.resolve('vite/package.json'))).href);
  const bundle = await build({ configFile: false, logLevel: 'error', build: {
    write: false, lib: { entry: resolve('tests/e2e/fake-radio.worker.ts'), formats: ['es'] },
  } });
  const { code } = bundle[0].output.find((chunk: { type: string }) => chunk.type === 'chunk');
  await page.route(/\/assets\/rtl\.worker-[^/]+\.js$/, (route) => route.fulfill({
    headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' },
    contentType: 'text/javascript', body: code,
  }));
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByLabel('Input source').selectOption('rtl-sdr');
  await expect(page.getByRole('option', { name: 'Fake RTL-SDR · test' })).toBeAttached();
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
  await expect(page.locator('html')).toHaveAttribute('data-usb-requested', 'yes');
  await expect(page.getByLabel('Sample rate (MS/s)')).toBeDisabled();
  const radio = page.getByLabel('RTL-SDR status');
  const tuned = radio.locator('div').filter({ hasText: 'Tuned center' }).locator('dd');
  await expect(tuned).toHaveText('390.738000 MHz');
  await page.getByLabel('Gain', { exact: true }).selectOption('auto');
  await expect(page.getByLabel('Gain', { exact: true })).toHaveValue('auto');
  await page.getByLabel('Gain', { exact: true }).selectOption('27');
  await expect(page.getByLabel('Gain', { exact: true })).toHaveValue('27');
  await page.getByLabel('PPM').fill('45');
  await page.getByLabel('PPM').press('Enter');
  await expect(page.getByLabel('PPM')).toHaveValue('45');
  await page.getByLabel('Bias tee').click();
  await expect(page.getByLabel('Bias tee')).toBeChecked();
  await page.getByLabel('Frequency (MHz)').fill('390.5');
  await page.getByLabel('Frequency (MHz)').press('Enter');
  await expect(tuned).toHaveText('390.788000 MHz');
  await expect(radio.locator('div').filter({ hasText: 'Reopens' }).locator('dd')).toHaveText('1');
  await expect(radio.locator('div').filter({ hasText: 'Bytes read' }).locator('dd')).toHaveText(/[1-9]/);
  const monitorTrunking = page.getByRole('region', { name: 'Trunking', exact: true });
  const maps = page.getByRole('tabpanel', { name: 'Channel maps' });
  const groups = page.getByRole('tabpanel', { name: 'Talkgroups' });
  await page.getByRole('tab', { name: 'Channel maps' }).click();
  await maps.getByLabel('Import channel map CSV').setInputFiles({ name: 'channels.csv', mimeType: 'text/csv',
    buffer: Buffer.from('channel_number,frequency_hz,name,mode\n1,390500000,Voice,p25\n') });
  await expect(maps.getByText('Saved channels.csv in this browser.')).toBeVisible();
  const rows = maps.getByRole('region', { name: 'Rows' });
  await expect(rows.getByText('1 rows', { exact: true })).toBeVisible();
  await expect(rows.getByText('In span', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Talkgroups' }).click();
  await groups.getByLabel('Import group list CSV').setInputFiles({ name: 'groups.csv', mimeType: 'text/csv',
    buffer: Buffer.from('id,mode,name\n100,A,Dispatch\n') });
  await expect(groups.getByText('Saved groups.csv in this browser.')).toBeVisible();
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await monitorTrunking.getByRole('button', { name: 'Apply lists' }).click();
  await expect(page.getByText(/Applied: Group list imported/)).toBeVisible();
  await monitorTrunking.getByRole('button', { name: 'Enable trunking' }).click();
  await expect(monitorTrunking.getByRole('button', { name: 'Disable trunking' })).toBeEnabled();
  const trunkingPath = info.outputPath('trunking.png');
  await page.screenshot({ path: trunkingPath, fullPage: true });
  await info.attach('Trunking controls', { path: trunkingPath, contentType: 'image/png' });
  await page.getByRole('tab', { name: 'Talkgroups' }).click();
  const group = groups.getByRole('listitem').filter({ hasText: '100 Dispatch' });
  await group.getByRole('button', { name: 'Hold' }).click();
  await expect(groups.getByText('Hold queued for TG 100.')).toBeVisible();
  await group.getByRole('button', { name: 'Lock out' }).click();
  await expect(group.getByText(/Locked out/)).toBeVisible();
  await expect(groups.getByText('Saved list edit and queued it for the decoder.')).toBeVisible();
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await monitorTrunking.getByRole('button', { name: 'Disable trunking' }).click();
  await expect(monitorTrunking.getByRole('button', { name: 'Enable trunking' })).toBeEnabled();
  const path = info.outputPath('fake-rtl-sdr.png');
  await page.screenshot({ path, fullPage: true });
  await info.attach('RTL-SDR controls', { path, contentType: 'image/png' });
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('status')).toHaveText('Stopped');
  await page.getByLabel('RTL-SDR device').selectOption('test');
  await expect(page.getByLabel('Sample rate (MS/s)')).toBeEnabled();
  await page.evaluate(() => { delete document.documentElement.dataset.usbRequested; });
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
  await expect(page.locator('html')).not.toHaveAttribute('data-usb-requested', 'yes');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('status')).toHaveText('Stopped');
  await page.reload();
  await page.getByLabel('Input source').selectOption('rtl-sdr');
  await expect(page.getByLabel('Frequency (MHz)')).toHaveValue('390.5');
  await expect(page.getByLabel('Gain', { exact: true })).toHaveValue('27');
  await expect(page.getByLabel('PPM')).toHaveValue('45');
  await expect(page.getByLabel('Bias tee')).toBeChecked();
  await page.getByRole('tab', { name: 'Talkgroups' }).click();
  await groups.getByLabel('Group list', { exact: true }).selectOption({ label: 'groups.csv' });
  await expect(groups.getByText(/100 Dispatch · Locked out/)).toBeVisible();
});
