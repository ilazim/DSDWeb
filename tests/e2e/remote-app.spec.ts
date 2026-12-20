// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expectConnected, openApp, pair, replay, openShare } from './remote-helpers';
import { join, resolve } from 'node:path';

const shots = process.env.DSDWEB_SHOT_DIR;

const request = (page: Page, command: string, params?: Record<string, unknown>) =>
  page.evaluate(({ command, params }) => (window as unknown as {
    dsdwebRemote: { request(c: string, p?: Record<string, unknown>): Promise<{ ok: boolean; code?: string }> };
  }).dsdwebRemote.request(command, params), { command, params });

test('a Listener pairs through the UI, sees live identity and calls, is refused control and is cut off when removed', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, previewURL), openApp(browser, previewURL, true),
  ]);
  try {
    const { invite } = await pair(host, client, 'Listener', 'Test phone');
    await expect(host.getByRole('table', { name: 'Members' }).getByText('Test phone')).toBeVisible();
    await expect(host.getByRole('table', { name: 'Active clients' }).getByText('Listener')).toBeVisible();

    // Disconnect without changing membership.
    await client.getByRole('button', { name: 'Disconnect' }).first().click();
    await expect(client.getByRole('heading', { name: 'Connect to a shared receiver' })).toBeVisible();

    // Reconnect as a known device, then let the receiver decode.
    await client.getByRole('button', { name: 'Reconnect to Roof receiver' }).click();
    await expectConnected(client, host);
    await expect(host.getByRole('table', { name: 'Active clients' }).getByText('Listener')).toBeVisible();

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

    await openShare(host);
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
    await expect(host.getByRole('table', { name: 'Active clients' })).toHaveCount(0);
    await expect(host.getByRole('table', { name: 'Audit log' }).getByRole('row', { name: /member removed/ })).toBeVisible();

    // The same browser still has its saved receiver and valid device key, but no membership.
    await client.getByRole('button', { name: 'Reconnect to Roof receiver' }).click();
    await expect(client.getByRole('alert')).toContainText('The receiver refused this invite or device.');
    await client.getByLabel('Invite key or link').fill(invite);
    await client.getByRole('button', { name: 'Connect with invite' }).click();
    await expect(client.getByRole('alert')).toContainText('The receiver refused this invite or device.');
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

test('LAN No expiry invites display host-only attribution and can revoke an active device after the use is spent', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, url)]);
  try {
    await openShare(host.page);
    await host.page.getByLabel('Invite name', { exact: true }).fill('Club desk');
    await host.page.getByLabel('Host comment', { exact: true }).fill('Host notes only');
    await host.page.getByLabel('Invite expiry').selectOption({ label: 'No expiry' });
    const { invite } = await pair(host.page, client.page, 'Listener', 'Club tablet');
    const payload = JSON.parse(Buffer.from(invite.split('.')[1], 'base64url').toString());
    expect(payload).toMatchObject({ e: null, l: 'Roof receiver' });
    expect(JSON.stringify(payload)).not.toMatch(/Club desk|Host notes only/);
    const active = host.page.getByRole('table', { name: 'Active clients' });
    await expect(active.getByRole('row', { name: /Club tablet.*Listener.*Club desk/ })).toBeVisible();
    const issued = host.page.getByRole('table', { name: 'Open invites' });
    await expect(issued.getByRole('row', { name: /Club desk.*Host notes only.*1\/1.*No expiry/ })).toBeVisible();
    await host.page.getByRole('button', { name: 'Revoke invite Club desk' }).click();
    await expect(active).toHaveCount(0);
    await client.page.getByRole('button', { name: 'Reconnect to Roof receiver' }).click();
    await expect(client.page.getByRole('alert')).toContainText('The receiver refused this invite or device.');
  } finally { await Promise.all([host.context.close(), client.context.close()]); }
});

test('remote controls honor the selected receiver, host opt-in, role and lock', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, desk, operator] = await Promise.all([openApp(browser, url), openApp(browser, url, true), openApp(browser, url, true)]);
  try {
    const h = host.page;
    const c = desk.page;
    const o = operator.page;
    await openShare(h);
    await h.getByRole('button', { name: 'Add receiver' }).click();
    const second = h.getByRole('region', { name: 'Receiver 2', exact: true });
    const iq = resolve('third_party/dsd-neo/tests/fixtures/iq');
    await second.getByLabel('Input source').selectOption('iq');
    await second.getByLabel('I/Q sidecar').setInputFiles(join(iq, 'dmr_voice_synth.iq.json'));
    await second.getByLabel('I/Q data').setInputFiles(join(iq, 'dmr_voice_synth.iq'));
    await pair(h, c, 'Owner', 'Desk');
    await pair(h, o, 'Operator', 'Operator phone');

    await expect(o.getByRole('button', { name: 'Tune', exact: true })).toBeVisible();
    await expect(o.getByRole('button', { name: 'Start decoder' })).toHaveCount(0);
    await expect(o.getByRole('button', { name: 'Replace receiver list' })).toHaveCount(0);
    for (const [command, params] of [['session.start', undefined], ['session.set_mode', { mode: 'dmr' }], ['import_group_list', { csv: 'id,mode,name\n100,A,Dispatch' }]] as const) {
      expect(await request(o, command, params)).toMatchObject({ ok: false, code: 'denied' });
    }
    await c.getByLabel('Select receiver').selectOption({ label: 'Receiver 2' });
    const start = c.getByRole('button', { name: 'Start decoder' });
    await expect(start).toBeDisabled();
    expect(await request(c, 'session.start')).toMatchObject({ ok: false, code: 'failed' });
    await second.getByLabel('Allow remote start and mode changes').check();

    const hostLock = second.getByRole('button', { name: 'Take over' });
    await hostLock.click();
    for (const [command, params] of [['session.set_mode', { mode: 'dmr' }], ['session.start', undefined], ['quit', undefined],
      ['rtl_set_gain', { value: 20 }], ['rtl_set_ppm', { value: -4 }], ['tg_hold_set', { value: 100 }],
      ['skip_slot', { value: 0, talkgroup: 100 }], ['lockout_slot', { value: 0, talkgroup: 100 }], ['import_channel_map_clear', undefined]] as const) {
      expect(await request(c, command, params)).toMatchObject({ ok: false, code: 'locked' });
    }
    await expect(start).toBeDisabled();
    await second.getByRole('button', { name: 'Release', exact: true }).click();

    expect(await request(c, 'session.set_mode', { mode: 'dmr', input: 'microphone' })).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(await request(c, 'import_group_list', { value: '/work/groups.csv' })).toMatchObject({ ok: false, code: 'invalid_params' });
    expect(await request(c, 'import_group_list', { csv: 'id,mode,name\ninvalid' })).toMatchObject({ ok: false, code: 'failed' });
    await c.getByLabel('List CSV', { exact: true }).fill('id,mode,name\n100,A,Dispatch\n');
    await c.getByRole('button', { name: 'Replace receiver list' }).click();
    await expect(c.getByText('List update sent.')).toBeVisible();
    await c.getByLabel('Remote decode mode').selectOption('dmr');
    await c.getByRole('button', { name: 'Apply decode mode' }).click();
    await expect(second.getByLabel('Decode mode')).toHaveValue('dmr');

    await start.click();
    await expect(c.getByLabel('Receiver health')).toContainText('Receiver 2 · Up');
    await expect(o.getByLabel('Receiver health')).toContainText('Main receiver · Down');
    await c.getByLabel('Remote decode mode').selectOption('auto');
    await c.getByRole('button', { name: 'Apply decode mode' }).click();
    await expect(c.getByText('Decode mode changed.')).toBeVisible();
    await expect(second.getByLabel('Decode mode')).toHaveValue('auto');
    await expect(c.getByLabel('Receiver health')).toContainText('Receiver 2 · Up');
    await c.getByRole('button', { name: 'Stop decoder' }).click();
    await expect(c.getByLabel('Receiver health')).toContainText('Receiver 2 · Down');
    await expect(c.getByText('Decoder stopped.')).toBeVisible();
    expect(await request(c, 'rtl_set_gain', { value: 25 })).toMatchObject({ ok: false, code: 'failed' });
    await second.getByLabel('Allow remote start and mode changes').uncheck();
    await expect(start).toBeDisabled();
  } finally { await Promise.all([host.context.close(), desk.context.close(), operator.context.close()]); }
});
