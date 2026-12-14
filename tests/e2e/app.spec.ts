// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';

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
    await expect(page.getByRole('status')).toHaveText('Replay complete');
    const call = page.getByRole('article', { name: /Slot \d+ call/ }).filter({ hasText: `TG ${talkgroup}` });
    await expect(call.getByText(`TG ${talkgroup}`, { exact: true })).toBeVisible();
    await expect(call.getByText(String(source), { exact: true })).toBeVisible();
    if (mode === 'p25-phase1') {
      const path = testInfo.outputPath('p25-receiver.png');
      await page.screenshot({ path });
      await testInfo.attach('P25 receiver', { path, contentType: 'image/png' });
      await page.setViewportSize({ width: 1024, height: 768 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024);
    }
  }
});
