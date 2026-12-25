// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { openInviteAccessStore } from './invite-access-store';
import { createInviteAccess } from './remote-directory';

const joined = { server_id: '70ff0c67-aa49-4df3-a257-7ecc878ed091', name: 'Roof', host_key: 'B'.padEnd(87, 'A'), role_id: 'listener', expires_at: null };

test('a device credential is created once per invite and survives a reload', async () => {
  const first = await openInviteAccessStore();
  const saved = await first.prepare('hash-a');
  expect(saved.credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(await first.prepare('hash-a')).toEqual(saved);
  expect((await first.prepare('hash-b')).credential).not.toBe(saved.credential);
  first.close();

  const second = await openInviteAccessStore();
  expect(await second.prepare('hash-a')).toEqual(saved);
  second.close();
});

test('a claimed receiver is stored, listed and forgotten with its credential', async () => {
  const store = await openInviteAccessStore();
  try {
    const saved = await store.prepare('hash-c');
    await store.remember(saved, joined);
    expect((await store.list()).find((item) => item.key === 'hash-c')).toEqual({ ...saved, receiver: joined });
    await store.forget('hash-c');
    expect((await store.list()).some((item) => item.key === 'hash-c')).toBe(false);
  } finally { store.close(); }
});

test('a stale credential cannot overwrite a newer one when remembering a receiver', async () => {
  const store = await openInviteAccessStore();
  try {
    const stale = await store.prepare('hash-d');
    await store.forget('hash-d');
    const fresh = await store.prepare('hash-d');
    await store.remember(stale, joined);
    expect((await store.list()).find((item) => item.key === 'hash-d')).toEqual(fresh);
  } finally { store.close(); }
});

test('receiver invite access survives reload and does not replace a legacy grant', async () => {
  const receiver = { key: 'same-key', host: joined.host_key, label: 'Roof', endpoint: 'https://receiver.test:8766', expires: null };
  const first = await openInviteAccessStore();
  const grant = await first.prepare(receiver.key);
  await first.remember(grant, joined);
  await first.receiverInvites.remember(receiver);
  first.close();
  const second = await openInviteAccessStore();
  try {
    expect(await second.receiverInvites.get(receiver.key)).toEqual(receiver);
    expect(await second.receiverInvites.list()).toContainEqual(receiver);
    await second.receiverInvites.forget(receiver.key);
    expect(await second.receiverInvites.get(receiver.key)).toBeUndefined();
    expect(await second.get(receiver.key)).toEqual({ ...grant, receiver: joined });
  } finally { second.close(); }
});

test('invite access calls only the anonymous RPCs, with the secret as an argument', async () => {
  const rpc = vi.fn((_name: string, _args: Record<string, string>) => Object.assign(Promise.resolve({ data: joined, error: null }), {
    abortSignal: async () => ({ data: joined, error: null }),
  }));
  const access = createInviteAccess({ rpc } as unknown as SupabaseClient);
  await expect(access.claim('t'.repeat(22), 'host', 'device', 'c'.repeat(43), 'proof')).resolves.toEqual(joined);
  await access.sendOffer('c'.repeat(43), 'r'.repeat(22), 'offer');
  await access.takeAnswer('c'.repeat(43), 'r'.repeat(22));
  expect(rpc.mock.calls.map((call) => call[0])).toEqual(['remote_claim_invite', 'remote_send_invite_offer', 'remote_take_invite_answer']);
  expect(rpc).toHaveBeenNthCalledWith(1, 'remote_claim_invite', { invite_token: 't'.repeat(22), expected_host_key: 'host', client_key: 'device', credential: 'c'.repeat(43), device_proof: 'proof' });
});

test('a refused claim surfaces the database message', async () => {
  const rpc = vi.fn(() => ({ abortSignal: async () => ({ data: null, error: { message: 'Invalid or unavailable invite' } }) }));
  const access = createInviteAccess({ rpc } as unknown as SupabaseClient);
  await expect(access.claim('t'.repeat(22), 'host', 'device', 'c'.repeat(43), 'proof')).rejects.toThrow('Invalid or unavailable invite');
});
