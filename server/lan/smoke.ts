// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Page } from '@playwright/test';
import type {} from './probe';

const [endpoint, directory, fingerprint, probeFile] = process.argv.slice(2);
if (![endpoint, directory, fingerprint, probeFile].every(Boolean)) throw new Error('Missing smoke arguments.');
const stateDir = directory!;
let stage = 'starting smoke';

async function waitFor<T>(callback: () => Promise<T | undefined>, timeout = 15_000): Promise<T> {
  const until = Date.now() + timeout;
  do {
    const result = await callback();
    if (result !== undefined) return result;
    await sleep(100);
  } while (Date.now() < until);
  throw new Error('Timed out.');
}

async function issueCommand(name: string, wait = true) {
  await writeFile(join(stateDir, `${name}.request`), '', { flag: 'wx', mode: 0o600 });
  if (!wait) return;
  return commandResult(name);
}

async function commandResult(name: string) {
  const path = join(stateDir, `${name}.done`);
  const result = await waitFor(async () => {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  });
  await unlink(path);
  return result;
}

async function joined(page: Page) {
  await page.getByLabel('Connection', { exact: true }).waitFor({ timeout: 20_000 });
  assert((await page.getByLabel('Connection', { exact: true }).innerText()).includes('Headless live view'));
}

async function savedMembership(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const target = localStorage.getItem('dsdweb.remote.reconnect');
    const names = (await indexedDB.databases()).map(({ name }) => name);
    if (!target || !/^receiver:[0-9a-f]{64}$/.test(target) || !names.includes('dsdweb-remote-identity')) {
      throw new Error('Client did not save a receiver identity.');
    }
    // This string is an internal storage lookup used only for the smoke's equality assertion.
    // The invite and private identity are never read or printed.
    return target;
  });
}

async function showReplay(page: Page) {
  const remote = page.getByRole('tabpanel', { name: 'Remote' });
  const observed = remote.getByText('851.375000', { exact: true }).waitFor({ timeout: 9000 });
  // Start observing both together: telemetry is not retained after replay EOF.
  const healthUp = page.getByLabel('Receiver health').getByText('Headless receiver · Up', { exact: true }).waitFor({ timeout: 9000 });
  await issueCommand('replay', false);
  try {
    await Promise.all([observed, healthUp]);
  } catch (error) {
    const health = await page.getByLabel('Receiver health').textContent({ timeout: 500 }).catch(() => undefined);
    const matches = await page.locator('[aria-label="Frequency"]').allTextContents();
    console.error(`Replay observations: receiver Up=${health?.includes('· Up') === true}; frequency nodes=${JSON.stringify(matches)}.`);
    throw error;
  }
  assert.deepEqual(await commandResult('replay'), { ok: true });
  await page.getByLabel('Receiver health').getByText('Headless receiver · Down', { exact: true }).waitFor();
}

const bundle = await readFile(probeFile!);
const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: [`--ignore-certificate-errors-spki-list=${fingerprint}`, '--disable-background-networking'] });
try {
  // One context stands in for an unchanged persistent browser profile. Reload does not re-use the invite.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('**/*', (route) => {
    return new URL(route.request().url()).origin === endpoint ? route.continue() : route.abort();
  });
  stage = 'unified invite and signed session';
  await issueCommand('issue');
  const invite = await readFile(join(stateDir, 'invite.key'), 'utf8');
  assert(invite.startsWith('dsdweb-invite2.'));
  const page = await context.newPage();
  await page.goto(`${endpoint}/#join=${invite}`);
  await joined(page);
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.getByRole('region', { name: 'Controls' }).count(), 0);
  assert.deepEqual(await issueCommand('counts'), { connected: 1, members: 1, invites: 1 });
  console.log('Unchanged client accepted the unified LAN invite and the host’s signed v3 session.');

  stage = 'real Rust telemetry in client';
  await showReplay(page);
  assert.equal(await page.getByRole('row', { name: 'Slot 1 call' }).count(), 0);
  console.log('Client showed receiver Up, the pinned fixture’s 851.375000 MHz and EOF Down; unresolved calls were withheld.');

  stage = 'saved reconnect';
  const saved = await savedMembership(page);
  await page.reload();
  await joined(page);
  assert.equal(await savedMembership(page), saved);
  assert.deepEqual(await issueCommand('counts'), { connected: 1, members: 1, invites: 1 });
  console.log('Browser reload reconnected using the saved device and the same one-use membership.');

  stage = 'active revoke and saved reconnect refusal';
  await issueCommand('revoke');
  await page.getByRole('alert').getByText('This device no longer has access.').waitFor();
  await page.getByRole('button', { name: 'Reconnect to Headless receiver' }).click();
  await page.getByRole('alert').getByText('The receiver refused this invite or device.').waitFor();
  assert.equal((await issueCommand('counts')).connected, 0);
  assert.equal((await issueCommand('counts')).invites, 0);
  await context.close();
  console.log('Revocation closed the active connection and blocked the saved-device reconnect.');

  stage = 'independent signed permission probe';
  await issueCommand('issue');
  const probeInvite = await readFile(join(stateDir, 'invite.key'), 'utf8');
  // The bridge accepts the designated host origin as a second origin. Give this isolated probe
  // its own page on the client origin, without changing the built app or any of its client pages.
  const probe = await browser.newContext();
  await probe.route(`${endpoint}/__headless-probe`, (route) => route.fulfill({ contentType: 'text/html', body: '<script defer src="/__headless-probe.js"></script>' }));
  await probe.route(`${endpoint}/__headless-probe.js`, (route) => route.fulfill({ contentType: 'text/javascript', body: bundle }));
  await probe.route('**/*', (route) => new URL(route.request().url()).origin === endpoint ? route.fallback() : route.abort());
  const probePage = await probe.newPage();
  await probePage.goto(`${endpoint}/__headless-probe`);
  await probePage.waitForFunction(() => Boolean(window.headlessDeniedProbe));
  assert.equal(await probePage.evaluate((key) => window.headlessDeniedProbe(key), probeInvite), true);
  await probe.close();
  await issueCommand('revoke');
  console.log('Authenticated command probe was denied tuning; the v3 grant contained only live.view and no media track.');
} catch {
  // Test diagnostics must never stringify the invite or reveal it through a navigation error.
  console.error(`LAN smoke failed at: ${stage}.`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
