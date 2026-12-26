// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import '../../packages/remote/node_modules/fake-indexeddb/auto/index.mjs';
import { openHostDb, type InviteRecord } from '../../packages/remote/src/host-db';
import { InviteStore } from '../../packages/remote/src/members';
import { bindHostedProfile, publishHostedGrant, recoverHostedPublishes } from './hosted-grants';
import { fromAdminPage, hostedControl, readHostedConfig } from './hosted-control';
import type { HostedMailbox } from './hosted-mailbox';

const receiverId = '9c898756-720f-43c6-a4ad-24136e7e6e1c';
const digest = 'a'.repeat(64);
const grant = (): InviteRecord => ({ id: 'synthetic-grant', label: 'Test', role: 'headless-view', expires: Date.now() + 60_000,
  boundAccess: true, maxUses: 1, routes: { lan: true, mailbox: receiverId, digest } });

test('a dual grant becomes usable only after remote confirmation and queues a local-first revoke', async () => {
  const db = await openHostDb('hosted-integration-confirmed');
  const store = new InviteStore(db);
  try {
    const invite = grant();
    const publish = vi.fn(async () => {
      expect(await store.list()).toEqual([]);
      expect(await store.hostedId(receiverId, digest)).toBeUndefined();
      expect(await store.pendingMailboxRevokes(receiverId)).toEqual([]);
      return true;
    });
    await expect(publishHostedGrant(db, invite, publish)).resolves.toBe(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(digest, invite.expires);
    expect(await store.hostedId(receiverId, digest)).toBe(invite.id);
    expect(await store.check(invite.id)).toMatchObject({ routes: { lan: true, mailbox: receiverId } });
    expect(await store.remove(invite.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(await store.pendingMailboxRevokes(receiverId)).toEqual([[receiverId, digest]]);
  } finally { db.close(); }
});

test('failed or interrupted hosted publication leaves only durable revocation work', async () => {
  const name = 'hosted-integration-uncertain';
  const db = await openHostDb(name);
  const store = new InviteStore(db);
  try {
    await bindHostedProfile(db, 'project-binding');
    await expect(publishHostedGrant(db, grant(), async () => { throw new Error('response lost after commit'); })).resolves.toBe(false);
    expect(await store.list()).toEqual([]);
    expect(await store.pendingMailboxRevokes(receiverId)).toEqual([[receiverId, digest]]);
    // Crash residue: pre-publish intent was committed, but no response was handled.
    await db.put('mailboxRevokes', true, [`publish:${receiverId}`, 'b'.repeat(64)]);
  } finally { db.close(); }
  const reopened = await openHostDb(name);
  try {
    await expect(bindHostedProfile(reopened, 'different-project')).rejects.toThrow(/different hosted receiver/);
    await recoverHostedPublishes(reopened, receiverId);
    expect(await new InviteStore(reopened).pendingMailboxRevokes(receiverId)).toEqual([[receiverId, digest], [receiverId, 'b'.repeat(64)]]);
    expect(await reopened.getAll('invites')).toEqual([]);
  } finally { reopened.close(); }
});

test('only the bound admin top frame can submit allowlisted calls after read-only mailbox verification', async () => {
  const admin = 'https://127.0.0.1:18877/';
  const frame = { url: () => admin };
  const page = { mainFrame: () => frame };
  const ready = vi.fn(async () => true);
  const publish = vi.fn(async () => { throw new Error('a sensitive adapter detail'); });
  const takeOffers = vi.fn(async () => []);
  const reject = vi.fn(async () => false);
  const mailbox: HostedMailbox = { ready, publish, takeOffers, revoke: vi.fn(async () => {}), active: reject, answered: reject, finish: reject };
  const lifetime = new AbortController();
  const control = hostedControl(mailbox, lifetime.signal);
  expect(fromAdminPage(page, page, { url: () => admin }, admin, () => control(['takeOffers', 8]))).toEqual({ ok: false });
  expect(fromAdminPage(page, page, frame, 'https://reader.example/', () => control(['takeOffers', 8]))).toEqual({ ok: false });
  expect(ready).not.toHaveBeenCalled();
  await expect(control(['register', 'no'])).resolves.toEqual({ ok: false });
  await expect(control(['takeOffers', 9])).resolves.toEqual({ ok: false });
  expect(ready).not.toHaveBeenCalled();
  ready.mockResolvedValueOnce(false);
  await expect(fromAdminPage(page, page, frame, admin, () => control(['takeOffers', 8]))).resolves.toEqual({ ok: false });
  expect(takeOffers).not.toHaveBeenCalled();

  const verified = hostedControl(mailbox, lifetime.signal);
  await expect(verified(['takeOffers', 8])).resolves.toEqual({ ok: true, value: [] });
  await expect(verified(['publish', digest, Date.now() + 1000])).resolves.toEqual({ ok: false });
  expect(publish).toHaveBeenCalledOnce();
  lifetime.abort();
  await expect(verified(['takeOffers', 8])).resolves.toEqual({ ok: false });
  expect(takeOffers).toHaveBeenCalledOnce();
});

test('hosted config keeps the owner file out of the browser and rejects served credentials and inexact origins', async () => {
  const work = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-hosted-integration-'));
  try {
    const app = join(work, 'web');
    await mkdir(app);
    await writeFile(join(work, 'owner'), '', { mode: 0o600 });
    await writeFile(join(app, 'owner'), '');
    const host = join(work, 'host.json');
    const config = { projectOrigin: 'https://project.example', receiverId, ownerCredentialFile: 'owner',
      publishableKey: 'sb_publishable_synthetic', hostKey: `BA${'a'.repeat(84)}A`, guestOrigin: 'https://guest.example' };
    const read = async (overrides = {}) => {
      await writeFile(host, JSON.stringify({ hosted: { ...config, ...overrides } }));
      return readHostedConfig(host, app, 'https://receiver.example', 'https://127.0.0.1:18877');
    };
    const parsed = await read();
    expect(parsed.page).toEqual({ receiverId, binding: expect.stringMatching(/^[a-f0-9]{64}$/), stunUrls: undefined });
    expect(parsed.service.ownerCredentialFile).toBe(join(work, 'owner'));
    await expect(read({ ownerCredentialFile: 'web/owner' })).rejects.toThrow(/outside the web/);
    await expect(read({ guestOrigin: 'https://guest.example/' })).rejects.toThrow(/Invalid/);
    await expect(read({ guestOrigin: 'https://project.example' })).rejects.toThrow(/distinct origin/);
    await expect(read({ projectOrigin: 'https://project.example/path' })).rejects.toThrow(/Invalid/);
    await expect(read({ stunUrls: ['turn:never.example'] })).rejects.toThrow(/Invalid/);
  } finally { await rm(work, { recursive: true, force: true }); }
});
