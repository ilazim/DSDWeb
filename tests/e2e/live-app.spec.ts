// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { mockRadioWorker } from './fake-radio';

test('creates a group list with its first talkgroup without CSV', async ({ page }, info) => {
  await page.addInitScript(() => {
    const device = { productName: 'Fake RTL-SDR', serialNumber: 'fixture', vendorId: 0x0bda, productId: 0x2838 };
    const usb = Object.assign(new EventTarget(), { getDevices: async () => [device] });
    Object.defineProperty(navigator, 'usb', { value: usb });
  });
  await mockRadioWorker(page);
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByRole('tab', { name: 'Talkgroups' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Talkgroups' });
  const lists = panel.getByLabel('Group list', { exact: true });
  const editor = panel.getByRole('list', { name: 'Talkgroup list editor' });
  const apply = panel.getByRole('button', { name: 'Apply lists' });
  await expect(lists.getByRole('option')).toHaveCount(1);
  await expect(apply).toBeDisabled();

  await panel.getByRole('button', { name: 'New group list' }).click();
  const form = panel.getByRole('form', { name: 'New group list' });
  await form.getByLabel('Group list name').fill('Fixture group list');
  await form.getByLabel('First talkgroup ID').fill('not an ID');
  await form.getByRole('button', { name: 'Save group list' }).click();
  await expect(panel.getByRole('alert')).toHaveText('Enter a valid talkgroup ID.');
  await expect(lists.getByRole('option')).toHaveCount(1);

  await form.getByLabel('First talkgroup ID').fill('101');
  await form.getByLabel('Talkgroup name (optional)').fill('Test dispatch');
  await form.getByRole('button', { name: 'Save group list' }).click();
  await expect(panel.getByText('Saved group list.')).toBeVisible();
  await expect(lists.locator('option:checked')).toHaveText('Fixture group list');
  await expect(editor.getByText('101 Test dispatch · Allow')).toBeVisible();

  await page.reload();
  await page.getByRole('tab', { name: 'Talkgroups' }).click();
  await lists.selectOption({ label: 'Fixture group list' });
  await expect(editor.getByText('101 Test dispatch · Allow')).toBeVisible();

  await page.getByRole('tab', { name: 'Monitor' }).click();
  const monitorTrunking = page.getByRole('region', { name: 'Trunking', exact: true });
  await expect(monitorTrunking.getByLabel('Group list', { exact: true }).locator('option:checked')).toHaveText('Fixture group list');
  await page.getByLabel('Input source').selectOption('rtl-sdr');
  await page.getByLabel('RTL-SDR device').selectOption('fixture');
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
  await page.getByRole('tab', { name: 'Talkgroups' }).click();
  await apply.click();
  await expect(panel.getByText('List changes queued. Check decoder status for the import result.')).toBeVisible();
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await expect(page.getByText('Applied: Group list imported -> 1 row', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Talkgroups' }).click();

  await panel.getByLabel('Import group list CSV').setInputFiles({ name: 'fixture-groups.csv', mimeType: 'text/csv',
    buffer: Buffer.from('id,mode,name\n102,A,Test mutual aid\n') });
  await expect(panel.getByText('Saved fixture-groups.csv in this browser.')).toBeVisible();
  await expect(lists.locator('option:checked')).toHaveText('fixture-groups.csv');
  await expect(editor.getByText('102 Test mutual aid · Allow')).toBeVisible();
});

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
  await mockRadioWorker(page);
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
  await group.getByRole('button', { name: 'Block 100' }).click();
  await expect(group.getByText(/· Block/)).toBeVisible();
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
  await expect(groups.getByText(/100 Dispatch · Block/)).toBeVisible();
});
