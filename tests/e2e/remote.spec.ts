// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Browser, type Page } from '@playwright/test';
import type {} from './remote-page';

async function openPair(browser: Browser) {
  // Separate contexts, as two devices would be: no shared storage.
  const [hostContext, clientContext] = await Promise.all([browser.newContext(), browser.newContext()]);
  const [host, client] = await Promise.all([hostContext.newPage(), clientContext.newPage()]);
  await Promise.all([host, client].map(async (page) => {
    await page.goto('/tests/e2e/remote.html');
    await page.waitForFunction(() => Boolean(window.remoteHost));
  }));
  return { host, client, close: () => Promise.all([hostContext.close(), clientContext.close()]) };
}

async function pair(host: Page, client: Page, role: 'listener' | 'operator', pinned?: (hostKey: string) => string) {
  const hostKey = await host.evaluate(() => window.remoteHost.init());
  const clientKey = await client.evaluate(() => window.remoteClient.init());
  await host.evaluate(([key, name]) => window.remoteHost.addMember(key, name), [clientKey, role] as const);
  const offer = await client.evaluate(() => window.remoteClient.createOffer());
  const answer = await host.evaluate((code) => window.remoteHost.accept(code), offer);
  return { hostKey, clientKey, connect: () => client.evaluate(([code, key]) => window.remoteClient.finish(code, key), [answer, pinned?.(hostKey) ?? hostKey] as const) };
}

test('a Listener connects through copy-paste codes, gets call frames and no control', async ({ browser }) => {
  const { host, client, close } = await openPair(browser);
  try {
    const { connect, hostKey } = await pair(host, client, 'listener');
    const session = await connect();
    expect(session.role).toEqual({ name: 'Listener', permissions: ['live.view', 'audio.listen'] });
    expect(session.safetyNumber).toMatch(/^\d{4}( \d{4}){4}$/);
    expect(hostKey).toHaveLength(87);

    await host.evaluate(() => window.remoteHost.publish('call', { type: 'call', seq: 1, slots: [{ slot: 0, state: 2, protocol_label: 'P25', tg_id: 100, src_id: 7, tg_text: 'TG 100', enc: false, key: 'deadbeef' }] }));
    await host.evaluate(() => window.remoteHost.publishSpectrum());
    await expect.poll(() => client.evaluate(() => window.remoteClient.frames().live.length)).toBe(1);
    const frames = await client.evaluate(() => window.remoteClient.frames());
    expect(frames.live[0]).toMatchObject({ topic: 'call', data: { slots: [{ tg_id: 100 }] } });
    expect(JSON.stringify(frames)).not.toContain('deadbeef');
    expect(frames.spectrum).toEqual([]);

    for (const command of ['rtl_set_freq', 'trunk_set', 'quit']) {
      expect(await client.evaluate((name) => window.remoteClient.request(name, { value: 1 }), command)).toEqual({ ok: false, code: 'denied' });
    }
    expect(await client.evaluate(() => window.remoteClient.history())).toEqual({ ok: false, code: 'denied' });

    const state = await host.evaluate(() => window.remoteHost.state());
    expect(state.executed).toEqual([]);
    expect(state.audit.filter((entry) => entry.type === 'denied').map((entry) => 'command' in entry && entry.command)).toEqual(['rtl_set_freq', 'trunk_set', 'quit', 'history.events']);
  } finally { await close(); }
});

test('an Operator is let through for a permitted command and refused the rest', async ({ browser }) => {
  const { host, client, close } = await openPair(browser);
  try {
    await (await pair(host, client, 'operator')).connect();
    expect(await client.evaluate(() => window.remoteClient.request('trunk_set', { value: 1 }))).toMatchObject({ ok: true, result: { cmd: 'trunk_set' } });
    expect(await client.evaluate(() => window.remoteClient.request('quit'))).toEqual({ ok: false, code: 'denied' });
    expect((await host.evaluate(() => window.remoteHost.state())).executed).toEqual([{ command: 'trunk_set', params: { value: 1 } }]);
    await host.evaluate(() => window.remoteHost.publishSpectrum());
    await expect.poll(() => client.evaluate(() => window.remoteClient.frames().spectrum.length)).toBe(1);
  } finally { await close(); }
});

test('the client refuses a host whose key is not the one from the invite', async ({ browser }) => {
  const { host, client, close } = await openPair(browser);
  try {
    const other = await client.evaluate(() => window.remoteClient.init());
    const { connect } = await pair(host, client, 'operator', () => other);
    await expect(connect()).rejects.toThrow(/does not match the invite|closed/);
    expect((await host.evaluate(() => window.remoteHost.state())).ready).not.toContain(true);
  } finally { await close(); }
});
