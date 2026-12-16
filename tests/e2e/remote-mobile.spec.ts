// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { openApp, pair, replay } from './remote-helpers';

test('a mobile browser opens the remote client and an Operator retains receiver controls', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const host = await openApp(browser, previewURL);
  const phone = await openApp(browser, previewURL, false, undefined, {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  });
  try {
    const client = phone.page;
    await expect(client.getByRole('main', { name: 'Remote client' })).toBeVisible();
    await expect(client.getByRole('tab', { name: /Monitor|Share/ })).toHaveCount(0);
    await expect(client.getByLabel('Input source')).toHaveCount(0);
    await expect(client.getByLabel('Color theme')).toBeVisible();
    await pair(host.page, client, 'Operator', 'Mobile operator');
    await replay(host.page, 'p25p1_c4fm_vc');
    await expect(client.getByRole('row', { name: 'Slot 1 call' })).toBeVisible();
    const controls = client.getByRole('region', { name: 'Controls' });
    await expect(controls.getByLabel('Frequency (MHz)')).toBeVisible();
    await controls.getByRole('button', { name: 'Disable trunking' }).click();
    await expect(controls.getByText('Trunking off.')).toBeVisible();
    expect(await client.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const decoderLoads = await client.evaluate(() => performance.getEntriesByType('resource')
      .filter(({ name }) => /\/engine\/dsd-neo\.(mjs|wasm)$/.test(new URL(name).pathname)).map(({ name }) => name));
    expect(decoderLoads).toEqual([]);
  } finally {
    await Promise.all([host.context.close(), phone.context.close()]);
  }
});

test('the explicit remote link works on a desktop browser without mounting a host', async ({ page }, info) => {
  await page.goto(`${String(info.config.metadata.previewURL)}/?remote=1`);
  await expect(page.getByRole('main', { name: 'Remote client' })).toBeVisible();
  // With the hosted project configured the one-invite box leads and the offline pairing form sits behind a button.
  const offline = page.getByRole('button', { name: 'Pair without internet' });
  if (await offline.isVisible()) {
    await expect(page.getByLabel('Invite key or link')).toBeVisible();
    await expect(page.getByLabel('Offer code')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Create offer' })).toBeHidden();
    await offline.click();
  }
  await expect(page.getByLabel('Invite', { exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Monitor' })).toHaveCount(0);
});
