// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Browser } from '@playwright/test';
import type {} from './remote-audio-page';

type RoleSpec = { name: string; permissions: string[]; talkgroups?: number[] };
const roles = {
  listener: { name: 'Listener', permissions: ['live.view', 'audio.listen'] },
  monitor: { name: 'Monitor', permissions: ['live.view', 'live.spectrum'] },
  // The fixture's voice call is on talkgroup 1.
  unrelatedFeed: { name: 'Feed', permissions: ['audio.listen', 'audio.talkgroups'], talkgroups: [999] },
  matchingFeed: { name: 'Feed', permissions: ['audio.listen', 'audio.talkgroups'], talkgroups: [1] },
} satisfies Record<string, RoleSpec>;

async function connectClient(browser: Browser, role: RoleSpec) {
  const [hostContext, clientContext] = await Promise.all([browser.newContext(), browser.newContext()]);
  const [host, client] = await Promise.all([hostContext.newPage(), clientContext.newPage()]);
  await Promise.all([host, client].map(async (page) => {
    await page.goto('/tests/e2e/remote-audio.html');
    await page.waitForFunction(() => Boolean(window.audioHost));
  }));
  const hostKey = await host.evaluate(() => window.audioHost.init());
  const clientKey = await client.evaluate(() => window.audioClient.init());
  await host.evaluate(([key, spec]) => window.audioHost.addMember(key, spec as never), [clientKey, role] as const);
  const offer = await client.evaluate(() => window.audioClient.createOffer());
  const answer = await host.evaluate((code) => window.audioHost.accept(code), offer);
  await client.evaluate(([code, key]) => window.audioClient.finish(code, key), [answer, hostKey] as const);
  await client.locator('body').click();
  expect(await client.evaluate(() => window.audioClient.resume())).toBe('running');
  return { host, client, close: () => Promise.all([hostContext.close(), clientContext.close()]) };
}

test('a Listener receives non-silent audio, with the talkgroup shown and delay stats', async ({ browser }) => {
  const { host, client, close } = await connectClient(browser, roles.listener);
  try {
    await expect.poll(() => client.evaluate(() => window.audioClient.receivers())).toBe(1);
    const replay = await host.evaluate(() => window.audioHost.replay());
    expect(replay.exit).toMatchObject({ code: 0, stopped: false });
    const seen = await client.evaluate(() => window.audioClient.seen());
    expect(seen.hasTrack).toBe(true);
    expect(seen.maxRms).toBeGreaterThan(0.01);
    expect(seen.loud).toBeGreaterThan(10);
    // The label that goes with the audio, and the end of it.
    expect(seen.playing.some((entry) => entry.calls.some((call) => call.tg_id === 1))).toBe(true);
    expect(seen.playing.at(-1)?.calls).toEqual([]);
    const stats = await client.evaluate(() => window.audioClient.stats());
    expect(stats.active).toBe(true);
    expect(stats.packetsReceived).toBeGreaterThan(50);
    expect(stats.listenerDelayMs).toBe(0);
    expect(stats.totalDelayMs).toBeGreaterThanOrEqual(0);
    // Volume and mute act on the playback and leave the received stream alone.
    await client.evaluate(() => window.audioClient.setVolume(0.25, true));
    expect(await client.evaluate(() => window.audioClient.stats().then((s) => s.active))).toBe(true);
  } finally { await close(); }
});

test('a Monitor gets no audio track at all', async ({ browser }) => {
  const { host, client, close } = await connectClient(browser, roles.monitor);
  try {
    const replay = await host.evaluate(() => window.audioHost.replay());
    expect(replay.exit).toMatchObject({ code: 0 });
    expect(replay.tracks).toEqual([false]);
    expect(await client.evaluate(() => window.audioClient.receivers())).toBe(0);
    expect(await client.evaluate(() => window.audioClient.transceivers())).toEqual([]);
    const seen = await client.evaluate(() => window.audioClient.seen());
    expect(seen.hasTrack).toBe(false);
    expect(seen.maxRms).toBe(0);
    expect(seen.playing).toEqual([]);
  } finally { await close(); }
});

test('a Feed limited to an unrelated talkgroup gets silence and no call labels', async ({ browser }) => {
  const { host, client, close } = await connectClient(browser, roles.unrelatedFeed);
  try {
    await expect.poll(() => client.evaluate(() => window.audioClient.receivers())).toBe(1);
    const replay = await host.evaluate(() => window.audioHost.replay());
    expect(replay.exit).toMatchObject({ code: 0 });
    expect(replay.stats[0]!.gated).toBeGreaterThan(0);
    const seen = await client.evaluate(() => window.audioClient.seen());
    expect(seen.hasTrack).toBe(true);
    expect(seen.maxRms).toBeLessThan(0.001);
    expect(seen.playing.every((entry) => entry.calls.length === 0)).toBe(true);
  } finally { await close(); }
});

test('a Feed limited to the fixture talkgroup hears it', async ({ browser }) => {
  const { host, client, close } = await connectClient(browser, roles.matchingFeed);
  try {
    await expect.poll(() => client.evaluate(() => window.audioClient.receivers())).toBe(1);
    await host.evaluate(() => window.audioHost.replay());
    expect((await client.evaluate(() => window.audioClient.seen())).maxRms).toBeGreaterThan(0.01);
  } finally { await close(); }
});
