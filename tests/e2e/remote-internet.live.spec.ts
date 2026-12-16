// SPDX-License-Identifier: GPL-3.0-or-later
// Live internet-mode check against a real Supabase project. Skipped unless all of these are set (CI skips it):
//   SUPABASE_TEST_URL, SUPABASE_TEST_KEY (publishable key), SUPABASE_TEST_EMAIL_A / _B, SUPABASE_TEST_PASSWORD_A / _B
// Run it with build/remote-internet-live.ps1. Both users sign in with a password inside the page (no email is sent), through the
// `dsdwebRemote.signIn` hook, which exists only in the e2e build, only for localhost pages and only with the debug flag set.
import { expect, test, type Page } from '@playwright/test';
import { openApp, expectConnected, replay } from './remote-helpers';

const env = process.env;
const ready = ['SUPABASE_TEST_URL', 'SUPABASE_TEST_KEY', 'SUPABASE_TEST_EMAIL_A', 'SUPABASE_TEST_PASSWORD_A',
  'SUPABASE_TEST_EMAIL_B', 'SUPABASE_TEST_PASSWORD_B'].every((name) => env[name]);

// A trace records the arguments of page.evaluate, which carry a password.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

const prefix = 'e2e-internet-';

/** Deletes the servers this test creates (members, invites and devices go with them). Never throws. */
async function sweep(): Promise<number> {
  try {
    const base = env.SUPABASE_TEST_URL!.replace(/\/$/, '');
    const key = env.SUPABASE_TEST_KEY!;
    const login = await fetch(`${base}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: env.SUPABASE_TEST_EMAIL_A, password: env.SUPABASE_TEST_PASSWORD_A }),
    });
    if (!login.ok) { console.log(`cleanup: sign-in as A failed (${login.status})`); return 0; }
    const { access_token: token } = await login.json() as { access_token: string };
    const removed = await fetch(`${base}/rest/v1/remote_servers?name=like.${encodeURIComponent(`${prefix}*`)}&select=id`, {
      method: 'DELETE', headers: { apikey: key, Authorization: `Bearer ${token}`, Prefer: 'return=representation' },
    });
    if (!removed.ok) { console.log(`cleanup: delete failed (${removed.status})`); return 0; }
    return ((await removed.json()) as unknown[]).length;
  } catch (error) {
    console.log('cleanup failed:', error instanceof Error ? error.message : 'unknown error');
    return 0;
  }
}

type Hook = { signIn(email: string, password: string): Promise<{ ok: boolean; error?: string }> };

async function signIn(page: Page, email: string, password: string) {
  await page.waitForFunction(() => Boolean((window as unknown as { dsdwebRemote?: Hook }).dsdwebRemote?.signIn), undefined, { timeout: 30_000 });
  const result = await page.evaluate(([mail, secret]) => (window as unknown as { dsdwebRemote: Hook }).dsdwebRemote.signIn(mail!, secret!), [email, password]);
  expect(result, 'password sign-in').toEqual({ ok: true });
}

test.describe('internet mode against the live project', () => {
  test.skip(!ready, 'Needs SUPABASE_TEST_URL, SUPABASE_TEST_KEY and the A/B test users (see build/remote-internet-live.ps1).');

  test('a member joins by invite link, sees live identity and calls over Realtime, and is cut off when revoked', async ({ browser }, info) => {
    test.setTimeout(300_000);
    const previewURL = String(info.config.metadata.previewURL);
    const name = `${prefix}${Date.now()}`;
    await sweep();
    const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
      openApp(browser, previewURL, true), openApp(browser, previewURL, true),
    ]);
    try {
      await signIn(host, env.SUPABASE_TEST_EMAIL_A!, env.SUPABASE_TEST_PASSWORD_A!);
      await signIn(client, env.SUPABASE_TEST_EMAIL_B!, env.SUPABASE_TEST_PASSWORD_B!);

      // A registers the receiver and makes an invite link.
      await host.getByRole('tab', { name: 'Share' }).click();
      await host.getByLabel('Share this receiver').check();
      await host.getByRole('group', { name: 'Sharing mode' }).getByRole('button', { name: 'Internet' }).click();
      await host.getByLabel('Internet receiver name').fill(name);
      await host.getByRole('button', { name: 'Register this receiver' }).click();
      const status = host.getByLabel('Internet status');
      await expect(status).toContainText(name, { timeout: 30_000 });
      await expect(status).toContainText('Online for members', { timeout: 60_000 });
      await host.getByLabel('Internet invite role').selectOption('listener');
      await host.getByRole('button', { name: 'Create invite link' }).click();
      const link = await host.getByLabel('Invite link', { exact: true }).inputValue();
      expect(link).toMatch(/#join=[A-Za-z0-9_-]{22,64}$/);

      // B redeems it and connects through Realtime signaling.
      await client.getByRole('tab', { name: 'Remote' }).click();
      await expect(client.getByLabel('Internet device name')).toBeVisible({ timeout: 30_000 });
      await client.getByLabel('Internet device name').fill('Live test phone');
      await client.getByLabel('Internet invite link').fill(link);
      await client.getByRole('button', { name: 'Accept invite' }).click();
      await expectConnected(client, host);
      await expect(client.getByLabel('Connection').getByText('Listener')).toBeVisible();

      // Live identity and calls reach B.
      await replay(host, 'p25p1_c4fm_cc');
      const system = client.getByLabel('System', { exact: true });
      await expect(system.getByText('0x140', { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(system.getByText('BEE00', { exact: true })).toBeVisible();
      await replay(host, 'p25p1_c4fm_vc');
      await expect(client.getByRole('row', { name: 'Slot 1 call' }).getByText('TG 1', { exact: true })).toBeVisible({ timeout: 60_000 });

      // A revokes B; B is cut off within a minute.
      await host.getByRole('tab', { name: 'Share' }).click();
      const members = host.getByRole('table', { name: 'Account members' });
      await expect(members).toBeVisible({ timeout: 30_000 });
      await members.getByRole('button', { name: /^Revoke member/ }).click();
      await expect(host.getByText('Member revoked.')).toBeVisible({ timeout: 30_000 });
      await expect(client.getByRole('heading', { name: 'Connect to a shared receiver' })).toBeVisible({ timeout: 60_000 });
      await expect(client.getByRole('alert')).toContainText('closed the connection');
    } finally {
      await Promise.all([hostContext.close(), clientContext.close()]).catch(() => undefined);
      console.log(`cleanup: removed ${await sweep()} test server row(s)`);
    }
  });
});
