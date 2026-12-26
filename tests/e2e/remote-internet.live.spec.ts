// SPDX-License-Identifier: GPL-3.0-or-later
// Use migrated in-process PostgreSQL in CI, or opt in to a separate live Supabase test project.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openApp, expectConnected, replay } from './remote-helpers';
import { hostedTestBackend } from './remote-hosted-backend';

const env = process.env;
const live = env.DSDWEB_TEST_HOSTED === '1' && env.SUPABASE_TEST_URL && env.SUPABASE_TEST_KEY;

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

type Hook = {
  deleteTestReceiver(name: string): Promise<boolean>;
};

const iceConfig = (page: Page) => page.evaluate(() => {
  const peer = (window as Window & { __peers?: RTCPeerConnection[] }).__peers?.at(-1);
  const config = peer?.getConfiguration();
  return { policy: config?.iceTransportPolicy, urls: config?.iceServers?.flatMap(({ urls }) => urls) };
});

test.describe('hosted internet sharing', () => {
  test('a signed-out host creates an invite; a signed-out recipient opens it, receives radio and is cut off on revocation', async ({ browser }, info) => {
    test.setTimeout(300_000);
    const previewURL = String(info.config.metadata.previewURL);
    const name = `e2e-internet-${randomUUID()}`;
    const backend = live ? undefined : await hostedTestBackend();
    const { page: host, context: hostContext } = await openApp(browser, `${previewURL}/?legacy-share=1`, true, undefined, undefined, backend?.intercept);
    let relayRequests = 0;
    const observeRelay = (context: BrowserContext) => context.on('request', (request) => {
      if (/\/rpc\/remote_.*relay/.test(new URL(request.url()).pathname)) relayRequests++;
    });
    observeRelay(hostContext);
    let clientContext: BrowserContext | undefined;
    let replayContext: BrowserContext | undefined;
    let registered = false;
    try {
      await expect(host.getByRole('button', { name: 'Local storage · Not signed in' })).toBeVisible();
      if (!live) {
        await host.getByRole('button', { name: 'Local storage · Not signed in' }).click();
        const account = host.getByRole('dialog', { name: 'Account' });
        await expect(account.getByText('Accounts are not configured in this build.')).toBeVisible();
        await account.getByRole('button', { name: 'Close' }).click();
      }
      await host.getByRole('tab', { name: 'Share' }).click();
      await expect(host.getByRole('button', { name: 'Invite link or key' })).toHaveAttribute('aria-pressed', 'true');
      await expect(host.getByLabel('Offer code')).toBeHidden();
      await host.getByLabel('Internet receiver name').fill(name);
      await host.getByRole('button', { name: 'Register this receiver' }).click();
      await expect(host.getByLabel('Internet status')).toContainText('Turn on Share this receiver');
      registered = true;
      const createInvite = host.getByRole('button', { name: 'Create invite link' });
      await expect(createInvite).toBeDisabled();
      await host.getByLabel('Share this receiver').check();
      await expect(host.getByLabel('Internet status')).toHaveText(`${name} · Ready for invites`, { timeout: 30_000 });
      await expect(createInvite).toBeEnabled();
      // Registration persists in this browser without an Auth session.
      await host.reload();
      await host.getByRole('tab', { name: 'Share' }).click();
      await host.getByLabel('Share this receiver').check();
      await expect(host.getByLabel('Internet status')).toHaveText(`${name} · Ready for invites`, { timeout: 30_000 });
      await host.getByLabel('Share this receiver').uncheck();
      await expect(createInvite).toBeDisabled();
      await host.getByLabel('Share this receiver').check();
      await expect(createInvite).toBeEnabled();
      await host.getByLabel('Internet invite role').selectOption('listener');
      await host.getByLabel('Invite name', { exact: true }).fill('Weekend shift');
      await host.getByLabel('Host comment', { exact: true }).fill('Private schedule');
      await host.getByLabel('Invite expiry').selectOption({ label: 'No expiry' });
      await host.getByLabel('Guest invite').check();
      await createInvite.click();
      const inviteBox = host.getByLabel('Invite link', { exact: true });
      await expect(inviteBox.or(host.getByRole('alert'))).toBeVisible();
      expect(await host.getByRole('alert').allTextContents()).toEqual([]);
      const link = await inviteBox.inputValue();
      const invite = new URL(link);
      expect(invite.origin).toBe(new URL(previewURL).origin);
      expect(invite.hash).toMatch(/^#join=[A-Za-z0-9_-]{22,64}\.B[A-Za-z0-9_-]{86}$/);
      await expect(host.getByRole('table', { name: 'Internet invites' }).getByRole('row', { name: /Weekend shift.*Private schedule.*No expiry/ })).toBeVisible();
      await backend?.approveRelay(name);

      // Pause the first answer in the local fixture and simulate WebRTC failing after it arrived.
      let releaseAnswer!: () => void;
      const holdAnswer = new Promise<void>((resolve) => { releaseAnswer = resolve; });
      const beforeClient = backend && (async (context: BrowserContext) => {
        await backend.intercept(context);
        observeRelay(context);
        await context.exposeFunction('waitForTestAnswer', () => holdAnswer);
        await context.addInitScript(() => {
          const prototype = RTCPeerConnection.prototype;
          const apply = prototype.setRemoteDescription;
          prototype.setRemoteDescription = async function () {
            prototype.setRemoteDescription = apply;
            await (window as unknown as { waitForTestAnswer: () => Promise<void> }).waitForTestAnswer();
            Object.defineProperty(this, 'connectionState', { configurable: true, value: 'failed' });
          };
        });
      });

      // The recipient only opens the link: device and receiver proofs run without an approval or sign-in step.
      const { page: client, context } = await openApp(browser, invite.href, true, undefined, undefined, beforeClient);
      clientContext = context;
      await expect(client.getByRole('button', { name: 'Local storage · Not signed in' })).toBeVisible();
      if (backend) {
        const status = client.getByRole('region', { name: 'Connect with an invite', exact: true }).getByRole('status');
        await expect(status).toContainText('The receiver answered. Checking the WebRTC connection…', { timeout: 25_000 });
        releaseAnswer();
        await expect(status).toContainText('The receiver answered, but the WebRTC connection failed.');
      }
      await expectConnected(client, host);
      await expect(client.getByRole('tab', { name: 'Remote' })).toHaveAttribute('aria-selected', 'true');
      await expect(client.getByLabel('Connection').getByText('Listener')).toBeVisible();
      await expect(host.getByRole('table', { name: 'Active clients' }).getByRole('row', { name: /Browser.*Listener.*Weekend shift/ })).toBeVisible();
      await expect(client.getByText(/Weekend shift|Private schedule/)).toHaveCount(0);
      await expect(client.getByText('Safety number')).toHaveCount(0);
      await expect(client.getByRole('dialog')).toHaveCount(0);
      await expect(client.getByRole('button', { name: 'Tune' })).toHaveCount(0);
      await expect(host.getByLabel('Pairing review')).toHaveCount(0);
      if (backend) {
        // An approval on the shared backend must not change the production web ICE policy.
        const expected = { policy: 'all', urls: ['stun:stun.cloudflare.com:3478'] };
        expect(await iceConfig(host)).toEqual(expected);
        expect(await iceConfig(client)).toEqual(expected);
        expect(relayRequests).toBe(0);
        const activeClient = host.getByRole('table', { name: 'Active clients' }).getByRole('row', { name: /Browser.*Listener.*Weekend shift/ });
        await expect(activeClient.getByRole('cell', { name: /^(?:Host|srflx)\b/ })).toBeVisible();
      }

      const copy = await openApp(browser, invite.href, false, undefined, undefined, backend?.intercept);
      replayContext = copy.context;
      await expect(copy.page.getByRole('alert')).toContainText('Invalid or unavailable invite');

      await client.getByRole('button', { name: 'Disconnect' }).click();
      await client.reload();
      await client.getByRole('tab', { name: 'Remote' }).click();
      await client.getByRole('button', { name: `Reconnect to ${name}` }).click();
      await expectConnected(client, host);

      // Live identity and calls reach B.
      await replay(host, 'p25p1_c4fm_cc');
      const system = client.getByLabel('System', { exact: true });
      await expect(system.getByText('0x140', { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(system.getByText('BEE00', { exact: true })).toBeVisible();
      await expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 60_000 });
      await replay(host, 'p25p1_c4fm_vc');
      await expect(client.getByRole('row', { name: 'Slot 1 call' }).getByText('TG 1', { exact: true })).toBeVisible({ timeout: 60_000 });

      // Revoking the issuing invite cuts off its live device and removes its grant.
      await host.getByRole('tab', { name: 'Share' }).click();
      const members = host.getByRole('table', { name: 'Invite devices' });
      await expect(members).toBeVisible({ timeout: 30_000 });
      await host.getByRole('button', { name: 'Revoke Weekend shift invite' }).click();
      await Promise.all([
        expect(host.getByText('Invite revoked.')).toBeVisible({ timeout: 30_000 }),
        expect(client.getByRole('alert')).toContainText('closed the connection', { timeout: 60_000 }),
        expect(members).toHaveCount(0),
      ]);
    } finally {
      try {
        const deleted = await host.evaluate((name) => (window as unknown as { dsdwebRemote?: Hook })
          .dsdwebRemote?.deleteTestReceiver(name), name);
        if (registered) expect(deleted, 'server row deleted').toBe(true);
      } finally {
        await Promise.all([hostContext.close(), clientContext?.close(), replayContext?.close()]);
        await backend?.close();
      }
    }
  });
});
