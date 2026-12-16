// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const shots = process.env.DSDWEB_SHOT_DIR;

test('fonts are self-hosted and disabled controls keep 4.5:1 contrast in every theme', async ({ page }, testInfo) => {
  const origin = new URL(String(testInfo.config.metadata.previewURL)).origin;
  const external: string[] = [];
  page.on('request', (request) => {
    if (/^https?:/.test(request.url()) && !request.url().startsWith(origin)) external.push(request.url());
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  if (shots) mkdirSync(shots, { recursive: true });
  const ratios: Record<string, number> = {};
  const mutedRatios: Record<string, number> = {};
  const contrastOf = (locator: import('@playwright/test').Locator) => locator.evaluate((element) => {
    const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]: number[]) => {
      const [x, y, z] = [r, g, b].map((v) => v! / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
    };
    const blend = (fg: number[], bg: number[]) => {
      const a = fg[3] ?? 1;
      return [0, 1, 2].map((i) => fg[i]! * a + bg[i]! * (1 - a));
    };
    const style = getComputedStyle(element);
    let bg = parse(getComputedStyle(document.body).backgroundColor);
    const own = parse(style.backgroundColor);
    if ((own[3] ?? 1) > 0) bg = blend(own, bg);
    const opacity = Number(style.opacity);
    let fg = blend(parse(style.color), bg);
    fg = [0, 1, 2].map((i) => fg[i]! * opacity + bg[i]! * (1 - opacity));
    const [a, b] = [lum(fg), lum(bg)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });

  for (const theme of ['dark', 'light', 'amber', 'red', 'oled', 'oled-red', 'graphite', 'steel', 'phosphor', 'warm-night', 'high-contrast']) {
    await page.addInitScript((value) => localStorage.setItem('dsdweb.theme', value), theme);
    await page.goto(origin);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const button = page.getByRole('button', { name: 'Start decode' });
    await expect(button).toBeDisabled();
    ratios[theme] = await contrastOf(button);
    mutedRatios[theme] = await contrastOf(page.locator('.muted').first());
    if (shots) await page.screenshot({ path: join(shots, `monitor-${theme}.png`) });
    if (shots && (theme === 'dark' || theme === 'light')) {
      await page.getByRole('tab', { name: 'Keys' }).click();
      await page.screenshot({ path: join(shots, `keys-${theme}.png`) });
    }
  }
  console.log('disabled contrast', JSON.stringify(ratios));
  console.log('muted contrast', JSON.stringify(mutedRatios));
  for (const [theme, ratio] of Object.entries(ratios)) expect(ratio, theme).toBeGreaterThanOrEqual(4.5);
  for (const [theme, ratio] of Object.entries(mutedRatios)) {
    if (['graphite', 'steel', 'phosphor', 'warm-night', 'high-contrast'].includes(theme)) expect(ratio, `muted ${theme}`).toBeGreaterThanOrEqual(4.5);
  }
  expect(external).toEqual([]);
  const fonts = await page.evaluate(() => document.fonts.ready.then(() => [...document.fonts].map((f) => `${f.family}:${f.weight}`)));
  expect(fonts.join()).toContain('Cascadia Mono');
});
