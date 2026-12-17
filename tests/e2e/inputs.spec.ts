// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import type {} from './inputs-page';

test('fake microphone decodes P25 group voice in realtime', async ({ page }, info) => {
  await page.goto('/tests/e2e/inputs.html');
  await page.waitForFunction(() => Boolean(window.microphoneReplay));
  expect(await page.evaluate(() => window.inputCapabilities)).toMatchObject({
    crossOriginIsolated: true, getUserMedia: true, browser: info.project.name === 'edge' ? 'edge' : 'chrome',
  });
  const result = await page.evaluate(() => window.microphoneReplay());
  await info.attach('microphone', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  expect(result.call).toEqual({ tg: 1, src: 1 });
  expect(result.pcmBytes).toBeGreaterThan(0);
  expect(result.peak).toBeGreaterThan(0);
  expect(result.inverted).toBe(true);
  expect(result.exit).toEqual({ code: 0, stopped: true });
});

test('fake WebUSB streams I/Q and reopens on a retune control-write failure', async ({ page }, info) => {
  await page.goto('/tests/e2e/inputs.html');
  await page.waitForFunction(() => Boolean(window.startRadio));
  await page.evaluate(() => window.startRadio());
  try {
    await expect.poll(() => page.evaluate(() => window.liveRadio.snapshot().radio?.bytesRead ?? 0)).toBeGreaterThan(3_000_000);
    await page.evaluate(() => window.liveRadio.changeSettings());
    await page.evaluate(() => window.liveRadio.tune(390_500_000));
    await expect.poll(() => page.evaluate(() => window.liveRadio.snapshot().radio)).toMatchObject({
      requestedFrequencyHz: 390_788_000, sampleRate: 1_152_000, recoveries: 1,
    });
  } finally {
    const result = await page.evaluate(() => window.liveRadio.stop());
    await info.attach('radio', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.error).toBeUndefined();
    expect(result.exit).toEqual({ code: 0, stopped: true });
    expect(result.controlDiagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'retune', outcome: 'applied', retries: 1, reopens: 1, stages: expect.arrayContaining([
        expect.objectContaining({ stage: 'tune', attempt: 0, fault: 'pipe-error' }),
        expect.objectContaining({ stage: 'restore-settings', attempt: 1 }),
        expect.objectContaining({ stage: 'reset-buffer', attempt: 1 }),
      ]) }),
    ]));
  }
});
