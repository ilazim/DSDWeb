// SPDX-License-Identifier: GPL-3.0-or-later
// Live internet-mode check against a real Supabase project. Skipped unless all of these are set (CI skips it):
//   SUPABASE_TEST_URL, SUPABASE_TEST_KEY (publishable key), SUPABASE_TEST_EMAIL_A / _B, SUPABASE_TEST_PASSWORD_A / _B
// Run it with build/remote-internet-live.ps1. Both users sign in with a password inside the page (no email is sent), through the
// `dsdwebRemote.signIn` hook, which exists only in the e2e build, only for localhost pages and only with the debug flag set.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openApp, expectConnected, replay } from './remote-helpers';

const env = process.env;
const ready = ['SUPABASE_TEST_URL', 'SUPABASE_TEST_KEY', 'SUPABASE_TEST_EMAIL_A', 'SUPABASE_TEST_PASSWORD_A',
  'SUPABASE_TEST_EMAIL_B', 'SUPABASE_TEST_PASSWORD_B'].every((name) => env[name]);

// A trace records the arguments of page.evaluate, which carry a password.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

type Hook = {
  signIn(email: string, password: string): Promise<{ ok: true; userId: string } | { ok: false; error: string }>;
  deleteTestReceiver(name: string, ownerId: string): Promise<number>;
};

async function signIn(page: Page, email: string, password: string): Promise<string> {
  await page.waitForFunction(() => Boolean((window as unknown as { dsdwebRemote?: Hook }).dsdwebRemote?.signIn), undefined, { timeout: 30_000 });
  const result = await page.evaluate(({ email, password }) => (window as unknown as { dsdwebRemote: Hook }).dsdwebRemote.signIn(email, password), { email, password });
  if (!result.ok) throw new Error(`Password sign-in failed (${result.error}).`);
  return result.userId;
}

test.describe('internet mode against the live project', () => {
  test.skip(!ready, 'Needs SUPABASE_TEST_URL, SUPABASE_TEST_KEY and the A/B test users (see build/remote-internet-live.ps1).');

  test('a member joins by invite link, sees live identity and calls over Realtime, and is cut off when revoked', async ({ browser }, info) => {
    test.setTimeout(300_000);
    const previewURL = String(info.config.metadata.previewURL);
    const name = `e2e-internet-${randomUUID()}`;
    const { page: host, context: hostContext } = await openApp(browser, previewURL, true);
    let clientContext: BrowserContext | undefined;
    let cleanupOwner: string | undefined;
    let registered = false;
    try {
      const ownerId = await signIn(host, env.SUPABASE_TEST_EMAIL_A!, env.SUPABASE_TEST_PASSWORD_A!);

      // A registers the receiver and makes an invite link.
      await host.getByRole('tab', { name: 'Share' }).click();
      await host.getByLabel('Share this receiver').check();
      await host.getByRole('group', { name: 'Sharing mode' }).getByRole('button', { name: 'Internet' }).click();
      await host.getByLabel('Internet receiver name').fill(name);
      cleanupOwner = ownerId;
      await host.getByRole('button', { name: 'Register this receiver' }).click();
      await expect(host.getByLabel('Internet status')).toContainText(name, { timeout: 30_000 });
      registered = true;
      await host.getByLabel('Internet invite role').selectOption('listener');
      await host.getByRole('button', { name: 'Create invite link' }).click();
      const link = await host.getByLabel('Invite link', { exact: true }).inputValue();
      const invite = new URL(link);
      expect(invite.origin).toBe(new URL(previewURL).origin);
      expect(invite.hash).toMatch(/^#join=[A-Za-z0-9_-]{22,64}\.B[A-Za-z0-9_-]{86}$/);

      // B opens the invite before signing in, then redeems it and connects over Realtime.
      const { page: client, context } = await openApp(browser, invite.href, true);
      clientContext = context;
      await expect(client.getByRole('tab', { name: 'Remote' })).toHaveAttribute('aria-selected', 'true');
      await expect(client.getByText('You have an invite link.', { exact: false })).toBeVisible();
      const memberId = await signIn(client, env.SUPABASE_TEST_EMAIL_B!, env.SUPABASE_TEST_PASSWORD_B!);
      expect(memberId).not.toBe(ownerId);
      await client.getByLabel('Internet device name').fill('Live test phone');
      await expect(client.getByText('An invite link is ready to accept.')).toBeVisible();
      await client.getByRole('button', { name: 'Accept invite' }).click();
      await expectConnected(client, host);
      await expect(client.getByLabel('Connection').getByText('Listener')).toBeVisible();

      // Live identity and calls reach B.
      await replay(host, 'p25p1_c4fm_cc');
      const system = client.getByLabel('System', { exact: true });
      await expect(system.getByText('0x140', { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(system.getByText('BEE00', { exact: true })).toBeVisible();
      await expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 60_000 });
      await replay(host, 'p25p1_c4fm_vc');
      await expect(client.getByRole('row', { name: 'Slot 1 call' }).getByText('TG 1', { exact: true })).toBeVisible({ timeout: 60_000 });

      // A revokes B; B is cut off within a minute.
      await host.getByRole('tab', { name: 'Share' }).click();
      const members = host.getByRole('table', { name: 'Account members' });
      await expect(members).toBeVisible({ timeout: 30_000 });
      await members.getByRole('button', { name: /^Revoke member/ }).click();
      await Promise.all([
        expect(host.getByText('Member revoked.')).toBeVisible({ timeout: 30_000 }),
        expect(client.getByRole('alert')).toContainText('closed the connection', { timeout: 60_000 }),
      ]);
    } finally {
      try {
        if (cleanupOwner) {
          const deleted = await host.evaluate(({ name, ownerId }) => (window as unknown as { dsdwebRemote: Hook })
            .dsdwebRemote.deleteTestReceiver(name, ownerId), { name, ownerId: cleanupOwner });
          if (registered) expect(deleted, 'server row deleted').toBe(1);
        }
      } finally {
        await Promise.all([hostContext.close(), clientContext?.close()]);
      }
    }
  });
});
