// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openApp, pair } from './remote-helpers';

const shots = process.env.DSDWEB_SHOT_DIR;

type Reply = { ok: boolean; code?: string };
const tune = (page: Page, value = 390_000_000) => page.evaluate((hz) => (window as unknown as { dsdwebRemote: { request(c: string, p?: object): Promise<Reply> } })
  .dsdwebRemote.request('rtl_set_freq', { value: hz }), value);
const lock = (page: Page, action: 'request' | 'release' | 'takeover') => page.evaluate((what) => (window as unknown as { dsdwebRemote: { lock(a: string): Promise<Reply & { status?: string }> } })
  .dsdwebRemote.lock(what), action);

// The receiver has no decoder running here, so a command that gets past the role and the lock fails with `failed`.
// What matters is which gate refused it: `denied` is the role, `locked` is the control lock.

test('one controller holds the lock: the other is refused until it is released or the lock expires, and the host sees every change', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: ann, context: annContext }, { page: bob, context: bobContext }] = await Promise.all([
    openApp(browser, previewURL, true, 3000), openApp(browser, previewURL, true), openApp(browser, previewURL, true),
  ]);
  try {
    await pair(host, ann, 'Operator', 'Ann phone');
    await pair(host, bob, 'Operator', 'Bob phone');
    await expect(ann.getByLabel('Control lock holder')).toHaveText('Control lock is free.');
    await expect(bob.getByLabel('Control lock holder')).toHaveText('Control lock is free.');

    // Ann tunes first and so takes the lock; Bob sees who holds it and his tune is refused by the host.
    expect((await tune(ann)).code).not.toBe('locked');
    expect((await tune(ann)).code).not.toBe('denied');
    await expect(ann.getByLabel('Control lock holder')).toHaveText('You hold the control lock.');
    await expect(bob.getByLabel('Control lock holder')).toContainText('Control lock held by Ann phone');
    expect(await tune(bob)).toEqual({ ok: false, code: 'locked' });
    await expect(host.getByLabel('Control lock holder')).toContainText('Held by Ann phone');

    // Bob asks for it; Ann sees the request, and releasing hands Bob a free lock.
    await bob.getByRole('button', { name: 'Request lock' }).click();
    await expect(ann.getByLabel('Control lock holder')).toContainText('Requested by Bob phone');
    await expect(host.getByText('Requested by Bob phone')).toBeVisible();
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await ann.screenshot({ path: join(shots, 'lock-indicator.png') });
    }
    await ann.getByRole('button', { name: 'Release lock' }).click();
    await expect(bob.getByLabel('Control lock holder')).toHaveText('Control lock is free.');
    expect((await tune(bob)).code).not.toBe('locked');
    await expect(bob.getByLabel('Control lock holder')).toHaveText('You hold the control lock.');
    expect(await tune(ann)).toEqual({ ok: false, code: 'locked' });

    // Bob goes quiet: the host lets the lock lapse (3 s in this test; 60 s normally) and Ann's tune goes through.
    await expect.poll(async () => (await tune(ann)).code, { timeout: 20_000, intervals: [500] }).not.toBe('locked');
    await expect(ann.getByLabel('Control lock holder')).toHaveText('You hold the control lock.');

    // An operator may not take the lock over; the owner's host can.
    expect(await lock(bob, 'takeover')).toEqual({ ok: false, code: 'denied' });
    await host.getByRole('button', { name: 'Take over' }).click();
    await expect(ann.getByLabel('Control lock holder')).toContainText('Control lock held by Host');
    expect(await tune(ann)).toEqual({ ok: false, code: 'locked' });

    const audit = host.getByRole('table', { name: 'Audit log' });
    for (const row of [/lock acquired/, /lock released/, /lock expired/, /lock taken/, /lock requested/, /denied.*rtl_set_freq.*locked/]) {
      await expect(audit.getByRole('row', { name: row }).first()).toBeVisible();
    }
    // The log can be narrowed by event and by member, and exported as CSV or JSON.
    await host.getByLabel('Filter by event').selectOption('lock_taken');
    await expect(audit.getByRole('row')).toHaveCount(2);
    await host.getByLabel('Filter by event').selectOption('');
    await host.getByLabel('Filter by member').selectOption({ label: 'Bob phone' });
    await expect(audit.getByRole('row', { name: /connected/ }).first()).toBeVisible();
    // Only Bob's rows are left: no row has Ann in its device column (her name can still appear in a detail, "held by Ann phone").
    await expect(audit.getByRole('cell', { name: 'Ann phone', exact: true })).toHaveCount(0);
    await expect(audit.getByRole('cell', { name: 'Bob phone', exact: true }).first()).toBeVisible();
    const [csv] = await Promise.all([host.waitForEvent('download'), host.getByRole('button', { name: 'CSV', exact: true }).click()]);
    expect(csv.suggestedFilename()).toBe('dsdweb-audit.csv');
    const [json] = await Promise.all([host.waitForEvent('download'), host.getByRole('button', { name: 'JSON', exact: true }).click()]);
    expect(json.suggestedFilename()).toBe('dsdweb-audit.json');
  } finally { await Promise.all([hostContext.close(), annContext.close(), bobContext.close()]); }
});

test('a custom role the owner makes applies to a connected client at once, and edits and deletion follow', async ({ browser }, info) => {
  const previewURL = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, previewURL, true), openApp(browser, previewURL, true),
  ]);
  try {
    await pair(host, client, 'Listener', 'Desk phone');
    expect((await tune(client)).code).toBe('denied');

    // Built-in roles are read-only templates; a new role starts empty and the decrypted-audio warning shows only when ticked.
    await host.getByRole('button', { name: 'New role' }).click();
    const editor = host.getByRole('form', { name: 'Role editor' });
    await editor.getByLabel('Role name').fill('Night desk');
    await expect(editor.getByLabel('Role id')).toHaveValue('night-desk');
    await expect(editor.getByRole('checkbox', { name: 'Decrypted audio' })).not.toBeChecked();
    await editor.getByRole('checkbox', { name: 'Decrypted audio' }).check();
    await expect(editor.getByRole('note')).toContainText('encrypted on air');
    await editor.getByRole('checkbox', { name: 'Decrypted audio' }).uncheck();
    await expect(editor.getByRole('note')).toHaveCount(0);
    await editor.getByRole('checkbox', { name: 'Live view', exact: true }).check();
    await editor.getByRole('checkbox', { name: 'Tune', exact: true }).check();
    // The delay is 0 to 120 s: the field refuses more, and nothing is saved.
    await editor.getByLabel('Listener delay').fill('999');
    expect(await editor.getByLabel('Listener delay').evaluate((input: HTMLInputElement) => input.validity.rangeOverflow)).toBe(true);
    await editor.getByRole('button', { name: 'Save role' }).click();
    await expect(host.getByRole('table', { name: 'Roles' }).getByRole('row', { name: /Night desk/ })).toHaveCount(0);
    await editor.getByLabel('Listener delay').fill('45');
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await host.screenshot({ path: join(shots, 'roles-editor.png') });
    }
    await editor.getByRole('button', { name: 'Save role' }).click();
    await expect(host.getByRole('table', { name: 'Roles' }).getByRole('row', { name: /Night desk/ })).toContainText('45 s');

    // Giving the connected Listener the new role changes what the host allows on the open connection.
    await host.getByLabel('Role of Desk phone').selectOption({ label: 'Night desk' });
    await expect.poll(async () => (await tune(client)).code, { timeout: 15_000 }).toBe('failed');
    await expect(host.getByRole('table', { name: 'Connected clients' }).getByText('Night desk')).toBeVisible();

    // Editing the role (tune off) reaches the open connection as well.
    await host.getByRole('button', { name: 'Edit Night desk' }).click();
    await host.getByRole('form', { name: 'Role editor' }).getByRole('checkbox', { name: 'Tune', exact: true }).uncheck();
    await host.getByRole('button', { name: 'Save role' }).click();
    await expect.poll(async () => (await tune(client)).code, { timeout: 15_000 }).toBe('denied');

    // A role in use cannot be deleted; once the member has another role it can.
    await host.getByRole('button', { name: 'Delete Night desk' }).click();
    await expect(host.getByRole('alert')).toContainText('still used');
    await host.getByLabel('Role of Desk phone').selectOption({ label: 'Listener' });
    await host.getByRole('button', { name: 'Delete Night desk' }).click();
    await expect(host.getByRole('table', { name: 'Roles' }).getByRole('row', { name: /Night desk/ })).toHaveCount(0);

    // Guest and limited invites, with a list and a revoke.
    await host.getByLabel('Invite role').selectOption({ label: 'Monitor' });
    await host.getByLabel('Receiver name', { exact: true }).fill('Guest pass');
    await host.getByLabel('Invite uses').fill('3');
    await host.getByLabel('Guest invite').check();
    await host.getByLabel('Guest minutes').fill('30');
    await host.getByRole('button', { name: 'Create invite' }).click();
    const invites = host.getByRole('table', { name: 'Open invites' });
    await expect(invites.getByRole('row', { name: /Guest pass.*guest.*Monitor.*0\/3/ })).toBeVisible();
    await host.getByRole('button', { name: 'Revoke invite Guest pass' }).click();
    await expect(invites.getByRole('row', { name: /Guest pass/ })).toHaveCount(0);
  } finally { await Promise.all([hostContext.close(), clientContext.close()]); }
});
