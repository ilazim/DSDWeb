// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import type {} from './worker-page';

test('selected RTL-SDR control grant drives channelized WASM voice without retuning or admitting the ungranted slot', async ({ page }, info) => {
  await page.goto('/tests/e2e/worker.html');
  await page.waitForFunction(() => typeof window.playReceiverSpan === 'function');
  const result = await page.evaluate(() => window.playReceiverSpan());
  await info.attach('Receiver span', { body: JSON.stringify(result), contentType: 'application/json' });
  expect(result.errors).toEqual([]);
  expect(result.tunes).toEqual([850_288_000]);
  expect(result.audio.length).toBeGreaterThan(0);
  for (const call of result.audio) expect(call).toMatchObject({ freqHz: 850_150_000, slot: 1, tg: 100, src: 1001 });
});
