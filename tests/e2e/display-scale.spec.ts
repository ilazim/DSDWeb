// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { expectNoPageOverflow } from './page-width';

test('desktop controls scale with usable viewport space and remain reachable in a narrow window', async ({ page }, info) => {
  await page.goto(String(info.config.metadata.previewURL));
  const source = page.getByLabel('Input source');
  const start = page.getByRole('button', { name: 'Start decode' });
  const frequency = page.locator('.readout-main .freq');
  for (const { width, height, scale } of [
    { width: 1280, height: 720, scale: 1 },
    { width: 1920, height: 1080, scale: 1.1 },
    { width: 2560, height: 1440, scale: 1.3 },
    { width: 3840, height: 2160, scale: 1.7 },
    { width: 3840, height: 720, scale: 1 },
    { width: 5120, height: 2880, scale: 1.75 },
  ]) {
    await page.setViewportSize({ width, height });
    const labelSize = await source.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    const frequencySize = await frequency.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    const heightPx = await start.evaluate((element) => element.getBoundingClientRect().height);
    expect(labelSize).toBeCloseTo(11.5 * scale, 1);
    expect(frequencySize).toBeCloseTo(32 * scale, 1);
    expect(heightPx).toBeCloseTo(24 * scale, 1);
    await expectNoPageOverflow(page, width);
  }

  await page.setViewportSize({ width: 854, height: 480 });
  await expectNoPageOverflow(page, 854);
  await source.focus();
  await expect(source).toBeFocused();
  await expect(source).toBeInViewport();
  await page.getByRole('tab', { name: 'Monitor' }).focus();
  await page.keyboard.press('End');
  await expect(page.getByRole('tab', { name: 'Remote' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Color theme')).toBeFocused();
  await expect(page.getByLabel('Color theme')).toBeInViewport();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
});
