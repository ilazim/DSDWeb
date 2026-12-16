// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expectConnected, openApp, pair, replay } from './remote-helpers';
import { join } from 'node:path';

const shots = process.env.DSDWEB_SHOT_DIR;

test('a Listener pairs through the UI, sees live identity and calls, is refused control and is cut off when removed', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, previewURL), openApp(browser, previewURL, true),
  ]);
  try {
    const { invite } = await pair(host, client, 'Listener', 'Test phone');
    await expect(host.getByRole('table', { name: 'Members' }).getByText('Test phone')).toBeVisible();
    await expect(host.getByRole('table', { name: 'Connected clients' }).getByText('Listener')).toBeVisible();

    // Disconnect without changing membership.
    await client.getByRole('button', { name: 'Disconnect' }).first().click();
    await expect(client.getByRole('heading', { name: 'Connect to a shared receiver' })).toBeVisible();

    // Reconnect as a known device, then let the receiver decode.
    await client.getByRole('button', { name: 'Reconnect' }).click();
    await host.getByRole('tab', { name: 'Share' }).click();
    await host.getByLabel('Offer code').fill(await client.getByLabel('Offer code').inputValue());
    await host.getByRole('button', { name: 'Review offer' }).click();
    await expect(host.getByLabel('Pairing review').getByText('Known device')).toBeVisible();
    await host.getByRole('button', { name: 'Approve' }).click();
    await client.getByLabel('Answer code').fill(await host.getByLabel('Answer code').inputValue());
    await client.getByRole('button', { name: 'Connect', exact: true }).click();
    await expectConnected(client, host);
    await host.getByRole('button', { name: 'Done' }).click();
    await expect(host.getByRole('table', { name: 'Connected clients' }).getByText('Listener')).toBeVisible();

    await replay(host, 'p25p1_c4fm_cc');
    const system = client.getByLabel('System', { exact: true });
    await expect(system.getByText('0x140', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(system.getByText('BEE00', { exact: true })).toBeVisible();
    await expect(system.getByText('0x14C', { exact: true })).toBeVisible();
    await expect(client.getByRole('tabpanel', { name: 'Remote' }).getByLabel('Frequency', { exact: true })).not.toHaveText('———.———');
    await expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 60_000 });

    await replay(host, 'p25p1_c4fm_vc');
    await expect(client.getByRole('row', { name: 'Slot 1 call' }).getByText('TG 1', { exact: true })).toBeVisible({ timeout: 30_000 });

    // A Listener has no controls on screen, and the host refuses the request if one is sent anyway.
    await expect(client.getByRole('region', { name: 'Controls' })).toHaveCount(0);
    await expect(client.getByRole('img', { name: 'Spectrum' })).toHaveCount(0);
    await expect(client.getByRole('img', { name: 'Waterfall' })).toHaveCount(0);
    await expect(client.getByRole('img', { name: 'Constellation' })).toHaveCount(0);
    await expect(client.getByRole('img', { name: 'Eye diagram' })).toHaveCount(0);
    const refused = await client.evaluate(() => (window as unknown as { dsdwebRemote: { request(c: string, p?: object): Promise<unknown> } })
      .dsdwebRemote.request('rtl_set_freq', { value: 390_000_000 }));
    expect(refused).toEqual({ ok: false, code: 'denied' });
    await expect(client.evaluate(() => (window as unknown as { dsdwebRemote: { request(c: string): Promise<unknown> } }).dsdwebRemote.request('list_commands')))
      .resolves.toEqual({ ok: false, code: 'unknown_command' });

    await host.getByRole('tab', { name: 'Share' }).click();
    const audit = host.getByRole('table', { name: 'Audit log' });
    await expect(audit.getByRole('row', { name: /denied.*rtl_set_freq/ })).toBeVisible();
    await expect(audit.getByRole('row', { name: /denied.*list_commands/ })).toBeVisible();
    await expect(audit.getByRole('row', { name: /connected/ }).first()).toBeVisible();
    expect(invite).toBeTruthy();

    if (shots) {
      mkdirSync(shots, { recursive: true });
      await host.screenshot({ path: join(shots, 'share-panel.png') });
      await client.getByRole('tab', { name: 'Remote' }).click();
      await client.screenshot({ path: join(shots, 'client-view.png') });
    }

    await host.getByRole('button', { name: 'Remove Test phone' }).click();
    await expect(client.getByRole('alert')).toContainText('closed the connection', { timeout: 10_000 });
    await expect(client.getByRole('heading', { name: 'Connect to a shared receiver' })).toBeVisible();
    await expect(host.getByRole('table', { name: 'Connected clients' })).toHaveCount(0);
    await expect(host.getByRole('table', { name: 'Audit log' }).getByRole('row', { name: /member removed/ })).toBeVisible();

    // The same browser still has its saved receiver and valid device key, but no membership.
    await client.getByRole('button', { name: 'Reconnect' }).click();
    await host.getByLabel('Offer code').fill(await client.getByLabel('Offer code').inputValue());
    await host.getByRole('button', { name: 'Review offer' }).click();
    await expect(host.getByRole('alert')).toContainText('This device has no invite and is not a member.');
    await expect(host.getByLabel('Pairing review')).toHaveCount(0);
    await expect(host.getByRole('table', { name: 'Members', exact: true })).toHaveCount(0);
  } finally { await Promise.all([hostContext.close(), clientContext.close()]); }
});

test('a Monitor receives the spectrum and has no controls', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, previewURL), openApp(browser, previewURL),
  ]);
  try {
    await pair(host, client, 'Monitor', 'Scanner');
    await replay(host, 'p25p1_c4fm_vc');
    const canvas = client.getByRole('img', { name: 'Spectrum' });
    await expect(canvas).toBeVisible();
    await expect.poll(() => canvas.evaluate((node) => {
      const element = node as HTMLCanvasElement;
      return element.getContext('2d')!.getImageData(0, 0, element.width, element.height).data.some((value) => value !== 0);
    }), { timeout: 30_000 }).toBe(true);
    // The same bounded frames also feed the waterfall, constellation and eye canvases.
    for (const name of ['Waterfall', 'Constellation', 'Eye diagram']) {
      const plot = client.getByRole('img', { name, exact: true });
      await expect(plot).toBeVisible();
      await expect.poll(() => plot.evaluate((node, plotName) => {
        const element = node as HTMLCanvasElement;
        const top = plotName === 'Waterfall' ? 1 : 0;
        const height = plotName === 'Waterfall' ? element.height - top : element.height / 2 - 3;
        const pixels = element.getContext('2d')!.getImageData(0, top, element.width, height).data;
        return pixels.some((value, i) => i % 4 === 1 && value > 82);
      }, name), { timeout: 30_000 }).toBe(true);
    }
    await expect(client.getByRole('region', { name: 'Controls' })).toHaveCount(0);
  } finally { await Promise.all([hostContext.close(), clientContext.close()]); }
});
