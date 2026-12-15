// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expectNoPageOverflow } from './page-width';

test('records a decoded call to OPFS, restores it after reload and deletes it', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByLabel('Record decoded calls').check();
  await page.getByLabel('WAV file', { exact: true }).setInputFiles(resolve('build/test-results/wav/p25p1_c4fm_vc.wav'));
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.locator('h1').click();
  await page.keyboard.press('Space');
  const status = page.getByRole('status');
  await expect(status).toHaveText(/^(Replay complete|Failed)$/, { timeout: 15_000 });
  await expect(status).toHaveText('Replay complete');
  await page.getByRole('tab', { name: 'Recordings' }).click();
  const recordings = page.getByRole('tabpanel', { name: 'Recordings' });
  const row = recordings.getByRole('listitem').filter({ hasText: /P25p1_slot1_TG1_src1_.*\.wav/ });
  await expect(row).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: 'Recordings' }).click();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Play', exact: true }).click();
  const player = recordings.locator('audio');
  await expect.poll(() => player.evaluate((element: HTMLAudioElement) => element.duration)).toBeGreaterThan(0.1);
  // Decode metadata without depending on the CI runner having an audio output device.
  await expect(player).toHaveAttribute('src', /^blob:/);
  const downloadEvent = page.waitForEvent('download');
  await row.getByRole('button', { name: 'Download' }).click();
  const download = await downloadEvent;
  const wav = await readFile((await download.path())!);
  expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
  expect(wav.readUInt32LE(24)).toBe(8000);
  expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
  expect(wav.subarray(44).some(Boolean)).toBe(true);
  await row.getByRole('button', { name: 'Delete' }).click();
  await expect(recordings.getByText('No saved calls.')).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: 'Recordings' }).click();
  await expect(row).toHaveCount(0);
});

test('shows map, quality and activity from worker telemetry and supports shortcuts at 1024 px', async ({ page }, info) => {
  await page.route(/\/assets\/engine\.worker-[^/]+\.js$/, async (route) => {
    const original = await route.fetch();
    // Prepend synthetic telemetry to the real worker so it crosses the normal NDJSON transport.
    const messages = [
      { type: 'metrics', seq: 10001, snr_db: 18.5, auto_ppm_enabled: true, auto_ppm_locked: true, auto_ppm_locked_ppm: 46 },
      { type: 'quality', seq: 10002, valid: true, cc_fec: { valid: true, ok: 101, err: 3, ok_pct: 97 } },
      { type: 'position', seq: 10003, pos_stream: '10', pos_seq: 1, protocol: 0, flags: 0, lat: 23.7, lon: 90.4,
        source_id: 100, source_text: '', label: 'Sample radio', rx_time: 1760000000 },
      { type: 'event', seq: 10004, update: false, row: { ring: '1', slot: 0, push: 1, category: 3, text: 'Test text payload',
        alias: 'Sample alias', gps: '23.7, 90.4', event: 'Fixture data', event_time: 1760000000 } },
    ];
    const ndjson = `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`;
    await route.fulfill({ headers: {
      'content-type': 'text/javascript', 'cross-origin-embedder-policy': 'require-corp',
    }, body: `${await original.text()}\n;self.addEventListener('message', ({data}) => {
      if (data.type !== 'decode') return;
      const send = self.postMessage.bind(self);
      self.postMessage = (message, transfer) => {
        if (message.type === 'exit') send({ type: 'ndjson', text: ${JSON.stringify(ndjson)} });
        send(message, transfer ?? []);
      };
    });` });
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByLabel('WAV file', { exact: true }).setInputFiles(resolve('build/test-results/wav/p25p1_c4fm_vc.wav'));
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.getByRole('button', { name: 'Start decode' }).click();
  await expect(page.getByRole('status')).toHaveText(/^(Replay complete|Failed)$/, { timeout: 15_000 });
  await expect(page.getByText('18.5 dB')).toBeVisible();
  await expect(page.getByText('101 / 3')).toBeVisible();
  await page.getByRole('tab', { name: 'Map', exact: true }).click();
  const map = page.getByRole('img', { name: 'Radio position map' });
  await expect(map.locator('circle')).toHaveCount(1);
  await expect(map.locator('image')).toHaveCount(0);
  async function checkGrid() {
    const result = await map.evaluate((node) => {
      const svg = node as SVGSVGElement;
      const bounds = svg.getBoundingClientRect();
      const paths = [...svg.querySelectorAll('path')].map((path) => path.getBoundingClientRect());
      const top = Math.min(...paths.map((path) => path.top));
      const bottom = Math.max(...paths.map((path) => path.bottom));
      const labels = [...svg.querySelectorAll('text[text-anchor="middle"]')].map((text) => text.getBoundingClientRect());
      return {
        widthRatio: Math.max(...paths.map((path) => path.width)) / bounds.width,
        minLabelGap: Math.min(...labels.slice(1).map((label, i) => label.left - labels[i].right)),
        verticalsMeetEdges: paths.filter((path) => path.height > 0)
          .every((path) => Math.abs(path.top - top) < 0.5 && Math.abs(path.bottom - bottom) < 0.5),
      };
    });
    expect(result.widthRatio).toBeGreaterThan(0.87);
    expect(result.minLabelGap).toBeGreaterThan(12);
    expect(result.verticalsMeetEdges).toBe(true);
  }
  await checkGrid();
  await page.getByRole('tab', { name: 'Monitor' }).click();
  for (const option of ['Text messages', 'Talker aliases', 'GPS events']) {
    await page.getByLabel('Event filter').selectOption({ label: option });
    await expect(page.getByText('Fixture data', { exact: true })).toBeVisible();
  }
  await page.locator('h1').click();
  const screenshot = info.outputPath('phase4-finish-1280.png');
  await page.screenshot({ path: screenshot, fullPage: true });
  await info.attach('Phase 4 console at 1280 px', { path: screenshot, contentType: 'image/png' });
  const idsInsideBand = () => page.evaluate(() => {
    const band = document.querySelector('.readout-band')!.getBoundingClientRect();
    const boxes = [...document.querySelectorAll('.ids > div')].map((el) => el.getBoundingClientRect());
    return { count: boxes.length, inside: boxes.every((b) => b.top >= band.top - 0.5 && b.bottom <= band.bottom + 0.5
      && b.left >= band.left - 0.5 && b.right <= band.right + 0.5) };
  });
  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 768 });
    const result = await idsInsideBand();
    expect(result.count).toBeGreaterThan(0);
    expect(result.inside).toBe(true);
    const clipped = await page.evaluate(() => {
      const ids = document.querySelector('.ids')!;
      const long: [string, string][] = [['Type', 'DMR Tier III · Capacity Max'], ['Vendor', 'Motorola'], ['CC', '8'],
        ['Net', '1'], ['Site', '48'], ['SYS', '0x2130'], ['Sync', '+DMR']];
      ids.innerHTML = long.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
      const band = document.querySelector('.readout-band')!.getBoundingClientRect();
      const last = ids.getBoundingClientRect();
      return { clipped: [...ids.querySelectorAll('dd')].some((dd) => dd.scrollWidth > dd.clientWidth),
        inside: last.bottom <= band.bottom + 0.5 && last.right <= band.right + 0.5, height: band.height,
        box: [last.top, last.bottom, last.left, last.right, band.top, band.bottom, band.left, band.right] };
    });
    expect(clipped.clipped).toBe(false);
    expect(clipped.inside, `${width}: ${JSON.stringify(clipped)}`).toBe(true);
    expect(clipped.height).toBeLessThanOrEqual(100);
  }
  await expectNoPageOverflow(page, 1024);
  await page.getByRole('tab', { name: 'Map', exact: true }).click();
  await checkGrid();
  const mapScreenshot = info.outputPath('radio-positions-1024.png');
  await page.getByRole('region', { name: 'Radio positions' }).screenshot({ path: mapScreenshot });
  await info.attach('Radio positions at 1024 px', { path: mapScreenshot, contentType: 'image/png' });
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await page.locator('h1').click();
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Return focus to the page before testing shortcuts outside form controls.
  await page.locator('h1').click();
  await page.keyboard.press('m');
  await expect(page.getByRole('switch', { name: 'Mute' })).toBeChecked();
  await page.keyboard.press('-');
  await expect(page.getByRole('slider', { name: 'Volume' })).toHaveValue('0.95');
});
