// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { mockRadioWorker } from './fake-radio';
import { openApp, pair, remoteTab } from './remote-helpers';

async function select(page: Page, id: number) {
  await remoteTab(page, 'Listen').click();
  const panel = page.getByRole('region', { name: 'Receive preferences' });
  await panel.getByLabel('Receive talkgroups').selectOption('only');
  const group = panel.getByLabel('Talkgroup ID', { exact: true });
  await group.fill(String(id));
  await group.press('Enter');
  await panel.getByRole('button', { name: 'Apply receive preferences' }).click();
  await expect(panel.getByText('Receive preferences applied.')).toBeVisible();
  const enable = page.getByRole('button', { name: 'Enable audio' });
  if (await enable.isVisible()) await enable.click();
  await page.locator('summary').filter({ hasText: 'Audio details' }).click();
}

function getCalls(page: Page) {
  return page.evaluate(() => (window as unknown as { dsdwebRemote: {
    request(command: string, params: { what: string }): Promise<unknown>;
  } }).dsdwebRemote.request('get', { what: 'call' }));
}

async function observe(page: Page) {
  return page.evaluateHandle(() => {
    const { dsdwebRemote, spanTraffic } = window as unknown as { dsdwebRemote: { level(): number }; spanTraffic: {
      snapshots: { slot: number; tg_id: number; kind: number; enc: boolean; callId: string }[][];
      audible: { tg_id: number; callId: string }[];
    } };
    const samples: { labels: string; rms: number }[] = [];
    const timer = setInterval(() => samples.push({
      labels: document.querySelector('[aria-label="Audio status"] dd')?.textContent ?? '',
      rms: dsdwebRemote.level(),
    }), 30);
    return { samples, ...spanTraffic, stop: () => clearInterval(timer) };
  });
}

test('two clients hear separate overlapping talkgroups from the same span receiver', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const url = String(info.config.metadata.previewURL);
  const [host, a, b, all] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`, true),
    openApp(browser, `${url}/?remote=1`, true), openApp(browser, `${url}/?remote=1`, false, undefined, {
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    })]);
  const page = host.page;
  try {
    await Promise.all([a.page, b.page].map(client => client.evaluate(() => {
      const snapshots: unknown[] = [];
      const audible: unknown[] = [];
      Object.assign(window, { spanTraffic: { snapshots, audible } });
      // The client opens the reliable channel before completing pairing.
      const create = RTCPeerConnection.prototype.createDataChannel;
      RTCPeerConnection.prototype.createDataChannel = function (...args) {
        const channel = create.apply(this, args);
        channel.addEventListener('message', ({ data }) => {
          if (typeof data !== 'string') return;
          const message = JSON.parse(data);
          if (message.type === 'live' && message.topic === 'call') snapshots.push(message.data.slots);
          if (message.type === 'audible') audible.push(...message.calls);
        });
        return channel;
      };
    })));
    await page.addInitScript(() => {
      const device = { productName: 'Fake RTL-SDR', serialNumber: 'span-fixture', vendorId: 0x0bda, productId: 0x2838 };
      const usb = Object.assign(new EventTarget(), { getDevices: async () => [device], requestDevice: async () => device });
      Object.defineProperty(navigator, 'usb', { value: usb });
      localStorage.setItem('dsdweb.rtl-settings', JSON.stringify({ frequencyHz: 600_000_000, ppm: 0, sampleRate: 1_152_000 }));
    });
    await mockRadioWorker(page);
    await page.route('**/fixture-span.cu8', route => route.fulfill({ path: resolve('build/test-results/wav/dmr-span-long.cu8') }));
    await page.reload();
    await pair(page, a.page, 'Listener', 'First span listener');
    await pair(page, b.page, 'Listener', 'Second span listener');
    await pair(page, all.page, 'Listener', 'Unfiltered span listener');
    await Promise.all([select(a.page, 101), select(b.page, 102)]);
    const [first, second] = await Promise.all([observe(a.page), observe(b.page)]);
    await page.getByRole('tab', { name: 'Channel maps' }).click();
    await page.getByLabel('Import channel map CSV').setInputFiles({ name: 'fixture.csv', mimeType: 'text/csv',
      buffer: Buffer.from('channel_number,frequency_hz,name,mode\n3,600150000,A,dmr\n5,600400000,B,dmr\n') });
    await expect(page.getByText('Saved fixture.csv in this browser.')).toBeVisible();
    await page.getByRole('tab', { name: 'Monitor' }).click();
    await page.getByLabel('Input source').selectOption('rtl-sdr');
    await page.getByLabel('Decode mode').selectOption('dmr');
    await page.getByLabel('Simultaneous trunking').check();
    // Check overlap on the host. Independent WebRTC jitter buffers need not play the same host tick together.
    const overlap = await page.evaluateHandle(() => {
      const observed = { bothActive: false, stop: () => observer.disconnect() };
      const observer = new MutationObserver(() => {
        const rows = document.querySelectorAll<HTMLTableRowElement>('section[aria-labelledby="receiver-title"] tr[data-live="true"]');
        const targets = Array.from(rows, row => row.cells[2]?.textContent);
        if (targets.includes('TG 101') && targets.includes('TG 102')) observed.bothActive = true;
      });
      observer.observe(document.querySelector('section[aria-labelledby="receiver-title"]')!, { subtree: true, childList: true, attributes: true, characterData: true });
      return observed;
    });
    await page.getByRole('button', { name: 'Connect' }).click();
    const cards = (client: Page) => client.getByRole('region', { name: 'Current calls' }).getByRole('article');
    const filtered = ([[a.page, 101, 1002], [b.page, 102, 1003]] as const).map(async ([client, tg, source]) => {
      // The voice workers start on the first grants; a busy runner can take longer than the default assertion timeout.
      const audible = client.getByLabel('Audio status').locator('dd');
      await expect(audible).toHaveText(`TG ${tg}`, { timeout: 15_000 });
      expect(await getCalls(client)).toEqual({ ok: true, result: { what: 'call', data: {
        type: 'call', seq: 0, slots: [expect.objectContaining({ tg_id: tg, src_id: source, kind: 2, enc: false, callId: expect.any(String) })],
      } } });
    });
    const allIds = cards(all.page).locator('dl > div:first-child strong');
    await Promise.all([...filtered, expect.poll(() => allIds.allTextContents(), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(['101', '102']))]);
    await Promise.all([first, second].map((handle, index) => expect.poll(() => handle.evaluate(({ samples }, tg) =>
      samples.some(sample => sample.labels === `TG ${tg}` && sample.rms > 0.005), 101 + index)).toBe(true)));
    await expect.poll(() => overlap.evaluate(({ bothActive }) => bothActive)).toBe(true);
    await overlap.evaluate(({ stop }) => stop());
    const results = await Promise.all([first, second].map(handle => handle.evaluate(({ samples, snapshots, audible, stop }) => {
      stop();
      return { samples, snapshots: snapshots.flat(), audible };
    })));
    await info.attach('Receiver call frames', { body: JSON.stringify(results), contentType: 'application/json' });
    const ids = results.map(({ snapshots, audible, samples }, index) => {
      const tg = 101 + index;
      expect(snapshots.length).toBeGreaterThan(0);
      expect(audible.length).toBeGreaterThan(0);
      const callId = snapshots[0].callId;
      expect(callId).toMatch(/^[0-9a-f-]{36}:\d+:\d+:\d+$/);
      for (const snapshot of snapshots) expect(snapshot).toEqual(expect.objectContaining({
        tg_id: tg, kind: 2, enc: false, callId, slot: 1 - index,
      }));
      for (const entry of audible) expect(entry).toEqual(expect.objectContaining({ tg_id: tg, callId }));
      expect(samples.every(sample => sample.labels === 'Silence' || sample.labels === `TG ${tg}`)).toBe(true);
      return callId;
    });
    expect(ids[0]).not.toBe(ids[1]);
    await Promise.all([a.page, b.page].map(client => remoteTab(client, 'Live').click()));
    await Promise.all([expect(cards(a.page).locator('dd strong')).toHaveText(['101', '1002']),
      expect(cards(b.page).locator('dd strong')).toHaveText(['102', '1003'])]);
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await Promise.all([a.page, b.page, all.page].map(client => expect(cards(client)).toHaveCount(0)));
  } catch (error) {
    const state = await Promise.allSettled([page, a.page, b.page, all.page].map(browserPage => browserPage.locator('body').innerText({ timeout: 1_000 })));
    await info.attach('Receiver and listener state at failure', { body: JSON.stringify(state), contentType: 'application/json' });
    throw error;
  } finally { await Promise.all([host.context.close(), a.context.close(), b.context.close(), all.context.close()]); }
});
