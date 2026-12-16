// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { expectConnected, openApp, openShare, pair, replay } from './remote-helpers';

const picker = (page: Page) => page.getByRole('region', { name: 'Talkgroups' });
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
  await expect(apply).toBeDisabled();
  await expect(panel.getByText(/Receive preferences applied|Some requested groups are outside your role/)).toBeVisible();
}

async function resume(page: Page) {
  const enable = page.getByRole('button', { name: 'Enable audio' });
  if (await enable.isVisible()) await enable.click();
}

async function replayFor(host: Page, allowed: Page, excluded: Page, fixture: string, tg: number, mode?: string) {
  // The previous WebRTC call may still be draining in the receiver's jitter buffer.
  await expect.poll(() => level(excluded), { timeout: 6000, intervals: [100] }).toBeLessThan(0.003);
  await replay(host, fixture, mode);
  const table = allowed.getByRole('table', { name: 'Calls', exact: true });
  let loudestExcluded = 0;
  const unexpected: string[] = [];
  let ended = false;
  const done = expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 30_000 }).finally(() => { ended = true; });
  const sampleExcluded = async () => {
    do {
      loudestExcluded = Math.max(loudestExcluded, await level(excluded));
      unexpected.push(...await excluded.getByRole('table', { name: 'Calls', exact: true }).getByRole('row').allTextContents());
      await new Promise((resolve) => setTimeout(resolve, 80));
    } while (!ended);
  };
  await Promise.all([done, sampleExcluded(), (async () => {
    await expect.poll(() => level(allowed), { timeout: 12_000, intervals: [100] }).toBeGreaterThan(0.01);
    await expect(table.getByText(`TG ${tg}`, { exact: true })).toBeVisible();
    await expect(allowed.getByLabel('Audio status').getByText(/packets/)).toBeVisible();
  })()]);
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
    await select(a.page, 1);
    await select(b.page, 100, true);
    await Promise.all([resume(a.page), resume(b.page)]);
    await replayFor(host.page, a.page, b.page, 'p25p1_c4fm_vc', 1);
    await replayFor(host.page, b.page, a.page, 'dmr_voice_synth', 100, 'dmr');

    await b.page.getByRole('button', { name: 'Audio only' }).click();
    await expect(b.page.getByRole('table', { name: 'Calls', exact: true })).toHaveCount(0);
    await expect(picker(b.page).getByLabel('Talkgroup audio mode')).toHaveValue('mix');
    await picker(a.page).getByRole('button', { name: /Remove .*1/ }).click();
    await picker(a.page).getByRole('button', { name: 'Apply receive preferences' }).click();
    await expect(picker(a.page).getByRole('button', { name: 'Apply receive preferences' })).toBeDisabled();
    await expect(picker(a.page).getByLabel('Selected talkgroups')).toHaveCount(0);
    await expect(a.page.getByRole('table', { name: 'Calls', exact: true })).toHaveCount(0);

    await b.page.reload();
    await b.page.getByRole('button', { name: 'Reconnect' }).click();
    await openShare(host.page);
    await host.page.getByLabel('Offer code').fill(await b.page.getByLabel('Offer code').inputValue());
    await host.page.getByRole('button', { name: 'Review offer' }).click();
    await host.page.getByRole('button', { name: 'Approve' }).click();
    await b.page.getByLabel('Answer code').fill(await host.page.getByLabel('Answer code').inputValue());
    await b.page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expectConnected(b.page, host.page);
    await expect(picker(b.page).getByLabel('Receive talkgroups')).toHaveValue('only');
    await expect(picker(b.page).getByRole('button', { name: 'Remove TG 100' })).toBeVisible();
    await expect(picker(b.page).getByLabel('Talkgroup audio mode')).toHaveValue('mix');
    await expect(b.page.getByRole('button', { name: 'Audio only' })).toHaveAttribute('aria-pressed', 'true');
    await b.page.getByRole('button', { name: 'Low', exact: true }).click();
    await expect(b.page.getByRole('img', { name: 'Spectrum' })).toHaveCount(0);
    expect(await b.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally { await Promise.all([host.context.close(), a.context.close(), b.context.close()]); }
});

test('a Feed cannot widen its host role by entering a talkgroup ID', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`)]);
  try {
    await pair(host.page, client.page, 'Feed', 'Limited listener');
    await select(client.page, 1);
    await expect(picker(client.page).getByText('Applied. Some requested groups are outside your role.')).toBeVisible();
    await expect(picker(client.page).getByLabel('Known talkgroup')).toHaveCount(0);
    await expect(client.page.getByRole('table', { name: 'Calls', exact: true })).toHaveCount(0);
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});
