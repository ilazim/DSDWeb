// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { expectNoPageOverflow } from './page-width';

test('decoder app replays P25 and DMR through the file picker', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(String(testInfo.config.metadata.previewURL));
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);

  for (const { fixture, mode, talkgroup, source } of [
    { fixture: 'p25p1_c4fm_vc', mode: 'p25-phase1', talkgroup: 1, source: 1 },
    { fixture: 'dmr_voice_synth', mode: 'dmr', talkgroup: 100, source: 1001 },
  ]) {
    await page.getByLabel('WAV file', { exact: true }).setInputFiles(resolve('build/test-results/wav', `${fixture}.wav`));
    await page.getByLabel('Decode mode').selectOption(mode);
    await page.getByRole('button', { name: 'Start decode' }).click();
    // Startup plus a full WASM decode can exceed the default 5 s assertion budget in CI.
    const status = page.getByRole('status');
    await expect(status).toHaveText(/^(Replay complete|Failed)$/, { timeout: 15_000 });
    await expect(status).toHaveText('Replay complete');
    const call = page.getByRole('row', { name: /Slot \d+ call/ }).filter({ hasText: `TG ${talkgroup}` });
    await expect(call.getByText(`TG ${talkgroup}`, { exact: true })).toBeVisible();
    await expect(call.getByText(String(source), { exact: true })).toBeVisible();
    const system = page.getByRole('region', { name: 'System & site' });
    await expect(system.getByText('Last known · Ended')).toBeVisible();
    await expect(system.getByText('Searching', { exact: true })).toHaveCount(0);
    await expect(system.getByText(/(?:Input|RF) Level CLIP/i)).toHaveCount(0);
    if (mode === 'p25-phase1') {
      await expect(system.getByText('0x293', { exact: true })).toBeVisible();
      await expect(system.getByText('+P25p1', { exact: true })).toBeVisible();
      const path = testInfo.outputPath('p25-receiver.png');
      await page.screenshot({ path });
      await testInfo.attach('P25 receiver', { path, contentType: 'image/png' });
      await page.setViewportSize({ width: 1024, height: 768 });
      await expectNoPageOverflow(page, 1024);
      // Wider fallback fonts (as on Linux runners) must not push the page past the viewport.
      await page.addStyleTag({ content: ':root { --sans: Verdana, sans-serif; --mono: "Courier New", monospace; } * { letter-spacing: .04em; }' });
      await expectNoPageOverflow(page, 1024);
    }
  }
});

test('I/Q replay draws DSP frames on all four canvases', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.goto(String(testInfo.config.metadata.previewURL));
  const plots = page.locator('body');
  await page.getByLabel('Input source').selectOption('iq');
  const fixture = resolve('third_party/dsd-neo/tests/fixtures/iq/p25p1_c4fm_vc');
  await page.getByLabel('I/Q sidecar').setInputFiles(`${fixture}.iq.json`);
  await page.getByLabel('I/Q data').setInputFiles(`${fixture}.iq`);
  await page.getByLabel('Decode mode').selectOption('p25-phase1');
  await page.getByRole('button', { name: 'Start decode' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
  for (const name of ['Spectrum', 'Waterfall', 'Constellation', 'Eye diagram']) {
    const canvas = plots.getByRole('img', { name, exact: true });
    // Ignore axes/grid: real traces contain green well above the grid's intensity.
    // For the waterfall, skip the newest row to check that history accumulated.
    await expect.poll(() => canvas.evaluate((node, plotName) => {
      const canvas = node as HTMLCanvasElement;
      const top = plotName === 'Waterfall' ? 1 : 0;
      const height = plotName === 'Constellation' || plotName === 'Eye diagram' ? canvas.height / 2 - 3 : canvas.height - top;
      const pixels = canvas.getContext('2d')!.getImageData(0, top, canvas.width, height).data;
      return pixels.some((value, i) => i % 4 === 1 && value > 82);
    }, name)).toBe(true);
  }
  await expect(page.getByRole('status')).toHaveText('Replay complete');
  await expect(plots.getByText('Last frame')).toBeVisible();
  const path = testInfo.outputPath('iq-signal-plots.png');
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach('I/Q signal plots', { path, contentType: 'image/png' });
});

test('control channel replays show the decoded system identity and decoder log', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.goto(String(testInfo.config.metadata.previewURL));
  const system = page.getByRole('region', { name: 'System & site' });
  const field = (name: string) => system.getByText(name, { exact: true }).locator('xpath=following-sibling::dd[1]');
  for (const { fixture, mode } of [{ fixture: 'p25p1_c4fm_cc', mode: 'p25-phase1' }, { fixture: 'dmr_t3_cc', mode: 'dmr' }]) {
    const base = resolve('third_party/dsd-neo/tests/fixtures/iq', fixture);
    await page.getByLabel('Input source').selectOption('iq');
    await page.getByLabel('I/Q sidecar').setInputFiles(`${base}.iq.json`);
    await page.getByLabel('I/Q data').setInputFiles(`${base}.iq`);
    await page.getByLabel('Decode mode').selectOption(mode);
    await page.getByRole('button', { name: 'Start decode' }).click();
    await expect(page.getByRole('status')).toHaveText('Replay complete', { timeout: 30_000 });
    if (mode === 'p25-phase1') {
      await expect(field('Type')).toHaveText('P25 trunked');
      await expect(field('NAC')).toHaveText('0x140');
      await expect(field('WACN')).toHaveText('BEE00');
      await expect(field('System ID')).toHaveText('0x14C');
      await expect(field('RFSS')).toHaveText('5');
      await expect(field('Site')).toHaveText('9');
    } else {
      await expect(field('Type')).toHaveText('DMR Connect Plus (Motorola)');
      await expect(field('Vendor')).toHaveText('Motorola');
      await expect(field('CC')).toHaveText('1');
      await expect(system.getByText('NAC', { exact: true })).toHaveCount(0);
    }
    await page.getByLabel('Event filter').selectOption('decoder');
    const log = page.getByLabel('Decoder log');
    await expect(log).toContainText(mode === 'dmr' ? 'Color Code=01' : 'Network Status Broadcast');
    const lines = (await log.textContent())!.split('\n').length;
    expect(lines).toBeLessThanOrEqual(500);
    await page.getByLabel('Event filter').selectOption('all');
  }
});

test('plots toggle removes the canvases, is remembered and defaults to on', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(String(testInfo.config.metadata.previewURL));
  const toggle = page.getByRole('button', { name: 'Plots', exact: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: 'Spectrum', exact: true })).toBeVisible();
  await toggle.click();
  await expect(page.getByRole('img', { name: 'Spectrum', exact: true })).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'Constellation', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('dsdweb.plots'))).toBe('off');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Plots', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('img', { name: 'Waterfall', exact: true })).toHaveCount(0);
});
