// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Locator, type Page } from '@playwright/test';
import { defaultReceiverId } from '../../packages/remote/src/permissions';
import { wavHeader } from '../../apps/web/src/recordings';
import { expectNoPageOverflow } from './page-width';
import { openApp, pair, remoteTab } from './remote-helpers';

async function seed(page: Page) {
  const count = 25;
  const rate = 8000;
  const pcmBytes = rate * 2 * 8;
  await page.evaluate(async ({ count, header, pcmBytes, receiver }) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('dsdweb-call-recordings', { create: true });
    const wav = new Blob([Uint8Array.from(header), new Uint8Array(pcmBytes)], { type: 'audio/wav' });
    for (let index = 1; index <= count; index++) {
      const name = `2026-12-25T12-00-${String(index).padStart(2, '0')}.000Z_P25p1_slot1_TG${index}_src1_${crypto.randomUUID()}__host_${receiver}_0_1.wav`;
      const writer = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await writer.write(wav);
      await writer.close();
    }
  }, { count, header: [...new Uint8Array(wavHeader(rate, pcmBytes))], pcmBytes, receiver: defaultReceiverId });
}

async function startFromLastRow(list: Locator, dock: Locator, scroller: Locator, boundary: Locator, touch = false) {
  await expect(list.getByRole('listitem')).toHaveCount(25);
  const row = list.getByRole('listitem').last();
  const play = row.getByRole('button', { name: 'Play', exact: true });
  await play.scrollIntoViewIfNeeded();
  const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
  const before = await scrollTop();
  expect(before).toBeGreaterThan(0);
  if (touch) await play.tap();
  else await play.press('Enter');
  await expect(dock.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'true');
  expect(Math.abs(await scrollTop() - before)).toBeLessThanOrEqual(1);
  if (!touch) await expect(row.getByRole('button', { name: 'Pause', exact: true })).toBeFocused();
  const audio = dock.locator('audio');
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);

  // A user can scroll the final action all the way above the dock, and the dock stops before the app chrome.
  await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const [last, player, footer] = await Promise.all([row.boundingBox(), dock.boundingBox(), boundary.boundingBox()]);
  expect(last!.y + last!.height).toBeLessThanOrEqual(player!.y);
  expect(player!.y + player!.height).toBeLessThanOrEqual(footer!.y);
  return { row, audio };
}

async function expectReleased(page: Page, url: string) {
  await expect.poll(() => page.evaluate((src) => fetch(src).then(() => false, () => true), url)).toBe(true);
}

test('local playback starts from the last row, seeks, switches tracks and releases the WAV', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(String(info.config.metadata.previewURL));
  await seed(page);
  await page.getByRole('tab', { name: 'Recordings' }).click();
  const pane = page.getByRole('tabpanel', { name: 'Recordings' });
  const list = pane.getByRole('list', { name: 'Saved recordings' });
  const dock = pane.getByRole('group', { name: 'Recording playback' });
  const { row, audio } = await startFromLastRow(list, dock, pane.locator('.recordings-scroll'), page.locator('.statusbar'));
  const initialUrl = (await audio.getAttribute('src'))!;
  await row.getByRole('button', { name: 'Pause', exact: true }).press('Space');
  await expect(dock.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  const seek = dock.getByRole('slider', { name: 'Seek recording' });
  await seek.fill('3');
  await expect(seek).toHaveAttribute('aria-valuetext', '0:03 of 0:08');
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused && element.currentTime === 3)).toBe(true);
  await expectNoPageOverflow(page, 1280);
  await info.attach('Desktop dock at the end of the list', { body: await page.screenshot(), contentType: 'image/png' });

  const other = list.getByRole('listitem').nth(23);
  await other.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(other).toHaveAttribute('aria-current', 'true');
  await expect(row).not.toHaveAttribute('aria-current', 'true');
  await expect(audio).toHaveAttribute('src', /^blob:/);
  await expectReleased(page, initialUrl);
  const secondUrl = (await audio.getAttribute('src'))!;
  await dock.getByRole('button', { name: 'Dismiss' }).press('Enter');
  await expect(dock).toBeHidden();
  await expect(pane.locator('.recordings-scroll')).toBeFocused();
  await expectReleased(page, secondUrl);
});

test('phone dock clears the last row and navigation and releases remote audio on disconnect', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, phone] = await Promise.all([openApp(browser, url), openApp(browser, `${url}/?remote=1`, false, undefined, {
    viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true,
  })]);
  const { page: client } = phone;
  try {
    await seed(host.page);
    await pair(host.page, client, 'Operator', 'Recording phone');
    const history = remoteTab(client, 'History');
    await history.tap();
    const emulation = await client.context().newCDPSession(client);
    await emulation.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 24 } });
    const recordings = client.getByRole('region', { name: 'Host recordings' });
    await recordings.getByRole('button', { name: 'Load latest recordings' }).tap();
    const dock = client.getByRole('group', { name: 'Host recording playback' });
    const nav = client.getByRole('navigation', { name: 'Remote client views' });
    const { audio } = await startFromLastRow(recordings.getByRole('list'), dock, client.locator('#mobile-panel-history .recordings-scroll'),
      nav, true);
    await expect(nav).toHaveCSS('padding-bottom', '24px');
    await dock.getByRole('button', { name: 'Pause', exact: true }).tap();
    await expect(dock.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await expectNoPageOverflow(client, 390);
    await info.attach('Phone dock above bottom navigation', { body: await client.screenshot(), contentType: 'image/png' });
    await client.setViewportSize({ width: 320, height: 670 });
    await expectNoPageOverflow(client, 320);

    const wav = (await audio.getAttribute('src'))!;
    await remoteTab(client, 'Listen').tap();
    await expect(dock).toBeHidden();
    await expectReleased(client, wav);
    await history.tap();
    await recordings.getByRole('button', { name: 'Play', exact: true }).first().tap();
    await expect(dock.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    const secondUrl = (await audio.getAttribute('src'))!;
    await host.page.getByRole('button', { name: 'Remove Recording phone' }).click();
    await expect(client.getByLabel('Invite key or link')).toBeVisible();
    await expectReleased(client, secondUrl);
  } finally { await Promise.all([host.context.close(), phone.context.close()]); }
});
