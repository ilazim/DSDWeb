// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { mockRadioWorker } from './fake-radio';
import { openApp, pair } from './remote-helpers';

declare global {
  interface Window { fakeUsb: { serials: string[]; prompts: number; fault(failReopens?: boolean): void } }
}

async function installRadio(page: Page) {
  await page.evaluate(() => {
    const device = { productName: 'Fake RTL-SDR', serialNumber: 'recovery-radio', vendorId: 0x0bda, productId: 0x2838 };
    const usb = new EventTarget();
    const serials: string[] = [];
    let prompts = 0;
    let worker: Worker;
    let failOpen = false;
    Object.assign(usb, {
      getDevices: async () => [device],
      requestDevice: async () => { prompts++; return device; },
    });
    Object.defineProperty(navigator, 'usb', { value: usb });
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, data, transfer) {
      if (data?.serialNumber) {
        serials.push(data.serialNumber);
        worker = this;
        post.call(this, { ...data, failOpen });
      } else Reflect.apply(post, this, arguments);
    };
    window.fakeUsb = { serials, get prompts() { return prompts; }, fault(failReopens = false) {
      failOpen = failReopens;
      worker.postMessage({ fault: true });
    } };
  });
  await mockRadioWorker(page);
}

test('USB recovery keeps a restricted client on its assigned receiver and stops at the retry limit', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, url)]);
  try {
    const page = host.page;
    await installRadio(page);
    await page.getByRole('tab', { name: 'Share' }).click();
    await page.getByRole('button', { name: 'Add receiver' }).click();
    const receiver = page.getByRole('region', { name: 'Receiver 2', exact: true });
    const dashboard = page.getByRole('region', { name: 'Host dashboard' }).getByLabel('Receiver 2', { exact: true });
    const id = await receiver.getByLabel('Receiver identity').locator('dd').innerText();
    await page.getByRole('button', { name: 'Copy Owner' }).click();
    const editor = page.getByRole('form', { name: 'Role editor' });
    await editor.getByLabel('Role name').fill('Restricted');
    await editor.getByRole('checkbox', { name: 'Restrict receiver selection' }).check();
    await editor.getByRole('checkbox', { name: `Receiver 2 (${id})` }).check();
    await editor.getByRole('button', { name: 'Save role' }).click();
    await pair(page, client.page, 'Restricted', 'USB client');
    const selected = client.page.getByLabel('Select receiver');
    await selected.selectOption(id);
    const health = client.page.getByLabel('Receiver health');
    await receiver.getByLabel('Input source').selectOption('rtl-sdr');
    await receiver.getByLabel('Decode mode').selectOption('p25-phase1');
    await receiver.getByRole('button', { name: 'Connect' }).click();
    await expect(health).toContainText('Receiver 2 · Up');
    await page.evaluate(() => window.fakeUsb.fault());
    await Promise.all([
      expect(dashboard).toContainText('Retrying'),
      expect(health).toContainText('Retrying'),
    ]);
    await expect(health).toContainText('Receiver 2 · Up');
    await expect(selected).toHaveValue(id);
    await expect(page.getByRole('table', { name: 'Connected clients' }).getByText('Restricted · Full · Receiver 2')).toBeVisible();
    expect(await page.evaluate(() => ({ prompts: window.fakeUsb.prompts, serials: window.fakeUsb.serials })))
      .toEqual({ prompts: 1, serials: ['recovery-radio', 'recovery-radio'] });

    await page.evaluate(() => window.fakeUsb.fault(true));
    await expect(health).toContainText('Receiver 2 · Down');
    await expect(health).toContainText('Failed', { timeout: 15_000 });
    await expect(dashboard).toContainText('Failed');
    await expect(receiver.getByRole('alert')).toContainText('RTL-SDR recovery failed after 3 attempts');
    await expect(selected).toHaveValue(id);
    // The successful reopen used the first slot in this local session's retry budget.
    expect(await page.evaluate(() => ({ prompts: window.fakeUsb.prompts, serials: window.fakeUsb.serials })))
      .toEqual({ prompts: 1, serials: Array(4).fill('recovery-radio') });
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('Stop and mode change cancel RTL-SDR recovery', async ({ page }, info) => {
  await page.goto(String(info.config.metadata.previewURL));
  await installRadio(page);
  await page.clock.install();
  await page.getByLabel('Input source').selectOption('rtl-sdr');
  const mode = page.getByLabel('Decode mode');
  await mode.selectOption('p25-phase1');
  const connect = page.getByRole('button', { name: 'Connect' });
  const status = page.getByRole('status');
  for (const cancel of [() => page.getByRole('button', { name: 'Stop' }).click(), () => mode.selectOption('dmr')]) {
    const attempts = await page.evaluate(() => window.fakeUsb.serials.length + 1);
    await connect.click();
    await expect(status).toHaveText('Decoding');
    // Pause the backoff clock so cancelling tests a queued retry regardless of browser load.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    await page.evaluate(() => window.fakeUsb.fault());
    await expect(status).toHaveText('Recovering RTL-SDR');
    await cancel();
    await expect(status).toHaveText('Stopped');
    await page.clock.fastForward(10_000);
    await expect(status).toHaveText('Stopped');
    expect(await page.evaluate(() => window.fakeUsb.serials.length)).toBe(attempts);
    await page.clock.resume();
  }
  await expect(mode).toHaveValue('dmr');
});
