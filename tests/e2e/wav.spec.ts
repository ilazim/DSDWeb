// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    decodeWav(fixture: string, mode: string): Promise<{
      exit: number;
      pcmBytes: number;
      nonzero: boolean;
      log: string;
    }>;
  }
}

for (const [label, fixture, mode, expected] of [
  ['P25 Phase 1 voice', 'p25p1_c4fm_vc', '-f1', 'Group Voice Channel User'],
  ['DMR voice', 'dmr_voice_synth', '-fs', 'Color Code=02 | VC6'],
]) {
  test(`${label} WAV`, async ({ page }, testInfo) => {
    await page.goto('/tests/e2e/decoder.html');
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    await page.waitForFunction(() => typeof window.decodeWav === 'function');
    const result = await page.evaluate(([fixture, mode]) => window.decodeWav(fixture, mode), [fixture, mode]);
    await testInfo.attach('decoder log', { body: result.log, contentType: 'text/plain' });
    expect(result.exit).toBe(0);
    expect(result.log).toContain(expected);
    expect(result.pcmBytes).toBeGreaterThan(0);
    expect(result.pcmBytes % 2).toBe(0);
    expect(result.nonzero).toBe(true);
  });
}
