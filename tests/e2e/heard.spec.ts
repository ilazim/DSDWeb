// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';

const optionValue = async (page: import('@playwright/test').Page, text: string) => {
  const select = page.getByLabel('Heard system');
  const value = await select.locator('option').evaluateAll((options, needle) =>
    options.find((option) => option.textContent?.includes(needle))?.getAttribute('value'), text);
  expect(value, `a heard system named ${text}`).toBeTruthy();
  return value!;
};

test('heard tab exports decoded systems and talkgroups and keeps them across a reload', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(String(info.config.metadata.previewURL));
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);

  for (const { fixture, mode } of [
    { fixture: 'p25p1_c4fm_vc', mode: 'p25-phase1' },
    { fixture: 'dmr_voice_synth', mode: 'dmr' },
  ]) {
    await page.getByLabel('WAV file', { exact: true }).setInputFiles(resolve('build/test-results/wav', `${fixture}.wav`));
    await page.getByLabel('Decode mode').selectOption(mode);
    await page.getByRole('button', { name: 'Start decode' }).click();
    await expect(page.getByRole('status')).toHaveText('Replay complete', { timeout: 20_000 });
  }

  await page.getByRole('tab', { name: 'Heard', exact: true }).click();
  const systems = page.getByLabel('Heard system');
  await expect(systems.locator('option')).toHaveCount(2);
  const talkgroups = page.getByRole('table', { name: 'Heard talkgroups' });
  const radios = page.getByRole('table', { name: 'Heard radio IDs' });

  const p25 = await optionValue(page, 'P25');
  await systems.selectOption(p25);
  const p25Row = talkgroups.locator('tbody tr').filter({ hasText: 'TG 1' });
  await expect(p25Row).toContainText('Clear');
  await expect(p25Row.locator('td').nth(2)).toHaveText('1');
  await expect(radios.locator('tbody tr').first().locator('td').first()).toHaveText('1');
  await expect(radios.locator('tbody tr').first()).toContainText('TG 1');

  const dmr = await optionValue(page, 'DMR');
  await systems.selectOption(dmr);
  const dmrRow = talkgroups.locator('tbody tr').filter({ hasText: 'TG 100' });
  await expect(dmrRow).toContainText('Clear');
  await expect(dmrRow.locator('td').nth(2)).toHaveText('1');
  await expect(radios.locator('tbody tr').first()).toContainText('1001');
  await expect(radios.locator('tbody tr').first()).toContainText('TG 100');

  const [workbook] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export to Excel', exact: true }).click(),
  ]);
  expect(workbook.suggestedFilename()).toBe('dsdweb-heard.xlsx');
  expect(await workbook.failure()).toBeNull();
  await expect(systems).toHaveValue(dmr);
  await expect(dmrRow.locator('td').nth(2)).toHaveText('1');

  const shots = process.env.DSDWEB_SCREENSHOTS;
  if (shots) {
    for (const theme of ['dark', 'light']) {
      await page.getByLabel('Color theme').selectOption(theme);
      await page.screenshot({ path: resolve(shots, `heard-${theme}.png`) });
    }
  }

  await page.waitForTimeout(500);
  await page.reload();
  await page.getByRole('tab', { name: 'Heard', exact: true }).click();
  await expect(page.getByLabel('Heard system').locator('option')).toHaveCount(2);
  await page.getByLabel('Heard system').selectOption(await optionValue(page, 'DMR'));
  await expect(page.getByRole('table', { name: 'Heard talkgroups' }).locator('tbody tr').filter({ hasText: 'TG 100' }))
    .toContainText('Clear');
});
