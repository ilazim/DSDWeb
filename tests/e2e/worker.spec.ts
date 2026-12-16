// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import type {} from './worker-page';

test('worker decodes P25 and DMR and can stop and restart', async ({ page }, testInfo) => {
  await page.goto('/tests/e2e/worker.html');
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  await page.waitForFunction(() => typeof window.decodeWorkerWav === 'function');

  const p25 = await page.evaluate(() => window.decodeWorkerWav('p25p1_c4fm_vc', 'p25-phase1'));
  await testInfo.attach('P25 worker session', { body: JSON.stringify(p25, null, 2), contentType: 'application/json' });
  expect(p25.welcome).toMatchObject({ type: 'welcome', protocol: 1, auth_required: false });
  expect(p25.catalog).toEqual({ count: p25.welcome.commands, hasQuit: true });
  expect(p25.exit).toEqual({ code: 0, stopped: false });
  expect(p25.statuses).toEqual(['starting', 'running', 'idle']);
  expect(p25.log).toContain('Group Voice Channel User - Group 1 Source 1');
  expect(p25.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'call', slots: expect.arrayContaining([
      expect.objectContaining({ protocol_label: 'P25p1', kind: 2, tg_id: 1, src_id: 1 }),
    ]) }),
    expect.objectContaining({ type: 'system', protocol: 'P25p1' }),
    expect.objectContaining({ type: 'status', available: true }),
  ]));

  const stopped = await page.evaluate(() => window.stopWorkerReplay('p25p1_c4fm_vc'));
  expect(stopped.ping).toMatchObject({ ok: true, protocol: 1, authenticated: true });
  expect(stopped.exit).toEqual({ code: 0, stopped: true });

  const dmr = await page.evaluate(() => window.decodeWorkerWav('dmr_voice_synth', 'dmr'));
  await testInfo.attach('DMR worker session', { body: JSON.stringify(dmr, null, 2), contentType: 'application/json' });
  expect(dmr.catalog).toEqual({ count: dmr.welcome.commands, hasQuit: true });
  expect(dmr.exit).toEqual({ code: 0, stopped: false });
  expect(dmr.log).toContain('Color Code=02 | VC6');
  expect(dmr.messages).toContainEqual(expect.objectContaining({ type: 'status', available: true }));
});

test('allow-list policy silences a talkgroup that is not listed', async ({ page }) => {
  await page.goto('/tests/e2e/worker.html');
  await page.waitForFunction(() => typeof window.policyPcm === 'function');
  const header = 'DEC,Mode,Name,Tag\n';
  expect(await page.evaluate((csv) => window.policyPcm('p25p1_c4fm_vc', csv), header + '999,A,Other,X\n')).toBe(0);
  expect(await page.evaluate((csv) => window.policyPcm('p25p1_c4fm_vc', csv), header + '1,A,One,X\n')).toBeGreaterThan(1000);
});

test('voice worker reassigns the complex ring and keeps tagged call events ordered', async ({ page }) => {
  await page.goto('/tests/e2e/worker.html');
  await page.waitForFunction(() => typeof window.playComplexVoice === 'function');
  const { exit, timeline } = await page.evaluate(() => window.playComplexVoice());
  expect(exit).toEqual({ code: 0, stopped: false });
  const ids = new Set<string>();
  for (const generation of [1, 2]) {
    const audio = timeline.findIndex(event => event.generation === generation && event.state === 'pcm');
    expect(audio).toBeGreaterThan(0);
    const { callId, slot, samplePos } = timeline[audio];
    expect(slot).toBeNull();
    expect(samplePos).toBeGreaterThanOrEqual(generation * 80_000);
    const start = timeline.findIndex(event => event.callId === callId && event.state === 'start');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(audio);
    expect(timeline.findIndex(event => event.callId === callId && event.state === 'end')).toBeGreaterThan(audio);
    ids.add(callId);
  }
  expect(ids.size).toBe(2);
});
