// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { expectConnected, forceTransportFailure, openApp, openShare, pair, remoteTab, replay } from './remote-helpers';

const picker = (page: Page) => page.getByRole('region', { name: 'Receive preferences' });
const calls = (page: Page) => page.getByRole('region', { name: /^(Current calls|Currently audible)$/ });
const level = (page: Page) => page.evaluate(() => (window as unknown as { dsdwebRemote: { level(): number } }).dsdwebRemote.level());

async function select(page: Page, id: number, mix = false) {
  const panel = picker(page);
  await panel.getByLabel('Receive talkgroups').selectOption('only');
  const group = panel.getByLabel('Talkgroup ID', { exact: true });
  await group.fill(String(id));
  await group.press('Enter');
  if (mix) await panel.getByLabel('Talkgroup audio mode').selectOption('mix');
  const apply = panel.getByRole('button', { name: 'Apply receive preferences' });
  await apply.click();
  await expect(apply).toHaveCount(0);
  await expect(panel.getByText(/Receive preferences applied|Some requested groups are outside your role/)).toBeVisible();
}

async function resume(page: Page) {
  await remoteTab(page, 'Listen').click();
  const enable = page.getByRole('button', { name: 'Enable audio' });
  if (await enable.isVisible()) await enable.click();
  await remoteTab(page, 'Live').click();
}

async function replayFor(host: Page, allowed: Page, excluded: Page, fixture: string, tg: number, mode?: string) {
  // The previous WebRTC call may still be draining in the receiver's jitter buffer.
  await expect.poll(() => level(excluded), { timeout: 6000, intervals: [100] }).toBeLessThan(0.003);
  await replay(host, fixture, mode);
  let loudestExcluded = 0;
  const unexpected: string[] = [];
  let ended = false;
  const done = expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 30_000 }).finally(() => { ended = true; });
  const sampleExcluded = async () => {
    do {
      loudestExcluded = Math.max(loudestExcluded, await level(excluded));
      unexpected.push(...await calls(excluded).getByRole('article').allTextContents());
      await new Promise((resolve) => setTimeout(resolve, 80));
    } while (!ended);
  };
  await Promise.all([
    done,
    sampleExcluded(),
    expect.poll(() => level(allowed), { timeout: 12_000, intervals: [100] }).toBeGreaterThan(0.01),
    (async () => {
      await expect(calls(allowed).getByRole('article').locator('dd strong').first()).toHaveText(String(tg));
      await remoteTab(allowed, 'Listen').click();
      const details = allowed.locator('details').filter({ has: allowed.locator('summary').filter({ hasText: 'Audio details' }) });
      if (await details.getAttribute('open') === null) await details.locator('summary').click();
      await expect(allowed.getByLabel('Audio details').getByText(/packets/)).toBeVisible();
      await remoteTab(allowed, 'Live').click();
    })(),
  ]);
  expect(unexpected).toEqual([]);
  expect(loudestExcluded).toBeLessThan(0.003);
}

test('two clients receive different replay talkgroups, edit in place, and restore selection after reload', async ({ browser }, info) => {
  test.setTimeout(150_000);
  const url = String(info.config.metadata.previewURL);
  const [host, a, b] = await Promise.all([
    openApp(browser, url), openApp(browser, `${url}/?remote=1`, true),
    openApp(browser, `${url}/?remote=1`, true, undefined, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }),
  ]);
  try {
    await pair(host.page, a.page, 'Listener', 'First listener');
    await pair(host.page, b.page, 'Listener', 'Second listener');
    await Promise.all([a.page, b.page].map((client) => remoteTab(client, 'Listen').click()));
    await expect(b.page.getByRole('region', { name: 'Receiver controls' })).toHaveCount(0);
    await expect(b.page.getByRole('button', { name: /^(Tune|Take lock|Request lock|Release lock|Enable trunking|Disable trunking|Skip|Lock out)$/ })).toHaveCount(0);
    await select(a.page, 1);
    await select(b.page, 100, true);
    await Promise.all([resume(a.page), resume(b.page)]);
    await replayFor(host.page, a.page, b.page, 'p25p1_c4fm_vc', 1);
    await replayFor(host.page, b.page, a.page, 'dmr_voice_synth', 100, 'dmr');

    await remoteTab(b.page, 'Listen').click();
    await b.page.getByLabel('Bandwidth').selectOption('audio');
    await expect(picker(b.page).getByLabel('Talkgroup audio mode')).toHaveValue('mix');
    await remoteTab(b.page, 'Live').click();
    await expect(b.page.getByRole('region', { name: 'Currently audible' })).toBeVisible();
    await expect(calls(b.page).getByText('Transmitting radio')).toHaveCount(0);
    await remoteTab(a.page, 'Listen').click();
    await picker(a.page).getByRole('button', { name: /Remove .*1/ }).click();
    await picker(a.page).getByRole('button', { name: 'Apply receive preferences' }).click();
    await expect(picker(a.page).getByRole('button', { name: 'Apply receive preferences' })).toHaveCount(0);
    await expect(picker(a.page).getByLabel('Selected talkgroups')).toHaveCount(0);
    await remoteTab(a.page, 'Live').click();
    await expect(calls(a.page).getByText('No current calls.')).toBeVisible();

    // A new transport must carry both saved filters before the next audio arrives.
    await forceTransportFailure(b.page);
    await expect(b.page.getByText(/Reconnecting to Roof receiver/)).toBeVisible();
    await expectConnected(b.page, host.page);
    await resume(b.page);
    await replayFor(host.page, b.page, a.page, 'dmr_voice_synth', 100, 'dmr');

    // The saved access resumes by itself after a reload; there is nothing to click.
    await b.page.reload();
    await expectConnected(b.page, host.page);
    // One connection per client (header plus two rows): the resume did not leave a duplicate behind.
    await openShare(host.page);
    await expect(host.page.getByRole('table', { name: 'Active clients' }).getByRole('row')).toHaveCount(3);
    await remoteTab(b.page, 'Listen').click();
    await expect(picker(b.page).getByLabel('Receive talkgroups')).toHaveValue('only');
    await expect(picker(b.page).getByRole('button', { name: 'Remove TG 100' })).toBeVisible();
    await expect(picker(b.page).getByLabel('Talkgroup audio mode')).toHaveValue('mix');
    await expect(b.page.getByLabel('Bandwidth')).toHaveValue('audio');
    await b.page.getByLabel('Bandwidth').selectOption('low');
    await expect(b.page.getByRole('img', { name: 'Spectrum' })).toHaveCount(0);
    expect(await b.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally { await Promise.all([host.context.close(), a.context.close(), b.context.close()]); }
});

test('a Feed cannot widen its host role by entering a talkgroup ID', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`)]);
  try {
    await pair(host.page, client.page, 'Feed', 'Limited listener');
    await expect(calls(client.page).getByRole('article')).toHaveCount(0);
    await remoteTab(client.page, 'Listen').click();
    await select(client.page, 1);
    await expect(picker(client.page).getByText('Applied. Some requested groups are outside your role.')).toBeVisible();
    await expect(picker(client.page).getByLabel('Known talkgroup')).toHaveCount(0);
    await remoteTab(client.page, 'Live').click();
    await expect(calls(client.page).getByText('No talkgroups to play')).toBeVisible();
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('a phone receiving an audio-only role shows the granted talkgroup without source metadata', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`, true, undefined, {
    viewport: { width: 360, height: 844 }, isMobile: true, hasTouch: true,
  })]);
  try {
    await openShare(host.page);
    await host.page.getByRole('button', { name: 'Copy Feed' }).click();
    const editor = host.page.getByRole('form', { name: 'Role editor' });
    await editor.getByLabel('Role name').fill('One talkgroup feed');
    await editor.getByLabel('Role talkgroups').fill('1');
    await editor.getByRole('button', { name: 'Save role' }).click();
    await expect(host.page.getByText('Role saved.')).toBeVisible();
    await pair(host.page, client.page, 'One talkgroup feed', 'Phone');
    await resume(client.page);
    await replay(host.page, 'p25p1_c4fm_vc');
    const call = calls(client.page).getByRole('article');
    await expect(call).toHaveCount(1);
    await expect(call.locator('dd strong')).toHaveText('1');
    await expect(call.getByText('Talkgroup', { exact: true })).toBeVisible();
    await expect(call.getByText(/Radio ID|Transmitting/)).toHaveCount(0);
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});
