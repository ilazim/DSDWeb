// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import type {} from './worker-page';

test('selected RTL-SDR control grants drive two WASM voice lanes without retuning and preserve both TDMA slots', async ({ page }, info) => {
  await page.goto('/tests/e2e/worker.html');
  await page.waitForFunction(() => typeof window.playReceiverSpan === 'function');
  const result = await page.evaluate(() => window.playReceiverSpan());
  await info.attach('Receiver span', { body: JSON.stringify(result), contentType: 'application/json' });
  expect(result.errors).toEqual([]);
  expect(result.tunes).toEqual([600_288_000]);
  expect(result.audio).toEqual(expect.arrayContaining([
    expect.objectContaining({ freqHz: 600_150_000, slot: 0, tg: 100, src: 1001 }),
    expect.objectContaining({ freqHz: 600_150_000, slot: 1, tg: 101, src: 1002 }),
    expect.objectContaining({ freqHz: 600_400_000, slot: 0, tg: 102, src: 1003 }),
  ]));
  const first = [100, 101, 102].map(tg => result.audio.find(call => call.tg === tg)!);
  expect(first[0].lane).toBe(first[1].lane);
  expect(first[0].lane).not.toBe(first[2].lane);
  expect(new Set(first.map(call => call.decoderCallId)).size).toBe(3);
  const overlap = Math.max(...first.map(call => call.samplePos));
  const overlapEnd = Math.min(...first.map(call => call.lastSamplePos));
  expect(overlapEnd).toBeGreaterThan(overlap);
  expect(result.grants.some(grant => grant.samplePos > overlap && grant.samplePos < overlapEnd)).toBe(true);
  for (const hz of [600_000_000, 600_150_000, 600_400_000]) {
    expect(result.peakFrequencies.some(peak => Math.abs(peak - hz) < 12_500)).toBe(true);
  }
});
