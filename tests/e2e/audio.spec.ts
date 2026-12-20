// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import type {} from './worker-page';

for (const fixture of [
  { name: 'p25p1_c4fm_vc', mode: 'p25-phase1', channels: 1, frames: 14400, rate: 44100 },
  { name: 'dmr_voice_synth', mode: 'dmr', channels: 2, frames: 25440, rate: 48000 },
] as const) {
  test(`${fixture.mode} paced I/Q replay plays through AudioWorklet`, async ({ page }, testInfo) => {
    await page.goto('/tests/e2e/worker.html');
    await page.waitForFunction(() => typeof window.playWorkerAudio === 'function');
    const result = await page.evaluate(({ name, mode, rate }) => window.playWorkerAudio(name, mode, rate), fixture);
    await testInfo.attach('AudioWorklet capture', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.exit).toEqual({ code: 0, stopped: false });
    expect(result.format).toEqual({ sampleRate: 8000, channels: fixture.channels });
    expect(result.bytes).toBe(fixture.frames * fixture.channels * 2);
    expect(result.stats).toEqual({
      writtenFrames: fixture.frames, overrunFrames: 0, underrunFrames: 0,
      playedFrames: Math.ceil(fixture.frames * fixture.rate / 8000), drained: true,
    });
    if (fixture.mode === 'dmr') {
      expect(result.gaps).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'voice-startup', voiceChangedAtMs: expect.any(Number), sampleRate: fixture.rate }),
      ]));
    }
    expect(result.rendered.audibleFrames).toBeGreaterThan(1000);
    expect(result.playedAtExit).toBeGreaterThan(fixture.rate / 2);
    expect(result.rendered.peak).toBeGreaterThan(0.01);
    expect(result.rendered.peak).toBeLessThanOrEqual(result.sourcePeak / 2 + 1e-6);
    expect(result.mutedGain).toBe(0);
    expect(result.restoredGain).toBe(0.5);
  });
}
