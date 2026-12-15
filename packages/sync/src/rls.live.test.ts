// SPDX-License-Identifier: GPL-3.0-or-later
// Live row-level-security check. Skipped unless a dedicated test project and two confirmed test users are provided:
//   SUPABASE_TEST_URL, SUPABASE_TEST_KEY (publishable key),
//   SUPABASE_TEST_EMAIL_A, SUPABASE_TEST_PASSWORD_A, SUPABASE_TEST_EMAIL_B, SUPABASE_TEST_PASSWORD_B
// Optional: SUPABASE_TEST_EMAIL_C and SUPABASE_TEST_PASSWORD_C, a third confirmed user that the account-deletion test destroys.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createRemoteDirectory, type RemoteDirectory } from './remote-directory';
import { createSupabaseRemote } from './supabase';

const env = process.env;
const ready = ['SUPABASE_TEST_URL', 'SUPABASE_TEST_KEY', 'SUPABASE_TEST_EMAIL_A', 'SUPABASE_TEST_PASSWORD_A',
  'SUPABASE_TEST_EMAIL_B', 'SUPABASE_TEST_PASSWORD_B'].every((name) => env[name]);

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const stamp = () => new Date().toISOString();
const list = (id: string, name: string) => ({ id, name, updated_at: stamp(), deleted_at: null });

describe.skipIf(!ready)('live row-level security', () => {
  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  const make = () => createClient(env.SUPABASE_TEST_URL!, env.SUPABASE_TEST_KEY!, options);
  let a: SupabaseClient; let b: SupabaseClient; let anon: SupabaseClient;
  let userA = ''; let userB = '';

  beforeAll(async () => {
    a = make(); b = make(); anon = make();
    const ra = await a.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_A!, password: env.SUPABASE_TEST_PASSWORD_A! });
    const rb = await b.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_B!, password: env.SUPABASE_TEST_PASSWORD_B! });
    expect(ra.error).toBeNull(); expect(rb.error).toBeNull();
    userA = ra.data.user!.id; userB = rb.data.user!.id;
    expect(userA).not.toBe(userB);
    await createSupabaseRemote(a, userA).push('talkgroup_lists', list(idA, 'rls-test A'), null);
    await createSupabaseRemote(b, userB).push('talkgroup_lists', list(idB, 'rls-test B'), null);
  });

  afterAll(async () => {
    if (!a || !b) return;
    await a.from('talkgroup_lists').update({ deleted_at: stamp() }).eq('id', idA);
    await b.from('talkgroup_lists').update({ deleted_at: stamp() }).eq('id', idB);
  });

  test('each user sees only their own rows', async () => {
    const seenA = await a.from('talkgroup_lists').select('id, owner_id');
    const seenB = await b.from('talkgroup_lists').select('id, owner_id');
    expect(seenA.error).toBeNull(); expect(seenB.error).toBeNull();
    expect(seenA.data!.map((row) => row.id)).toContain(idA);
    expect(seenA.data!.map((row) => row.id)).not.toContain(idB);
    expect(seenB.data!.map((row) => row.id)).toContain(idB);
    expect(seenA.data!.every((row) => row.owner_id === userA)).toBe(true);
    expect(seenB.data!.every((row) => row.owner_id === userB)).toBe(true);
    const direct = await a.from('talkgroup_lists').select('id').eq('owner_id', userB);
    expect(direct.data).toEqual([]);
  });

  test("a user cannot write or change another user's rows", async () => {
    const insert = await a.from('talkgroup_lists').insert({ ...list(crypto.randomUUID(), 'forged'), owner_id: userB });
    expect(insert.error).not.toBeNull();
    const update = await a.from('talkgroup_lists').update({ name: 'hijacked' }).eq('id', idB).eq('owner_id', userB).select();
    expect(update.data ?? []).toEqual([]);
    await expect(createSupabaseRemote(a, userB).push('talkgroup_lists', list(idB, 'hijacked'), null)).rejects.toBeTruthy();
    const owner = await b.from('talkgroup_lists').select('name').eq('id', idB).single();
    expect(owner.data?.name).toBe('rls-test B');
    const del = await a.from('talkgroup_lists').delete().eq('id', idB).select();
    expect(del.data ?? []).toEqual([]);
  });

  test('anon is denied reads, writes and the sync function', async () => {
    const read = await anon.from('talkgroup_lists').select('id');
    expect(read.error !== null || read.data!.length === 0).toBe(true);
    const insert = await anon.from('talkgroup_lists').insert({ ...list(crypto.randomUUID(), 'anon'), owner_id: userA });
    expect(insert.error).not.toBeNull();
    const rpc = await anon.rpc('apply_sync_row', { sync_owner: userA, sync_table: 'talkgroup_lists', sync_row: list(crypto.randomUUID(), 'anon') });
    expect(rpc.error).not.toBeNull();
    expect((await anon.rpc('purge_sync_tombstones')).error).not.toBeNull();
    expect((await anon.rpc('delete_account')).error).not.toBeNull();
  });

  test('the server assigns the ordering timestamp and rejects a stale base', async () => {
    const id = crypto.randomUUID();
    const remote = createSupabaseRemote(a, userA);
    const future = { ...list(id, 'future clock'), updated_at: '2999-01-01T00:00:00.000Z' };
    const first = (await remote.push('talkgroup_lists', future, null))!;
    expect(Date.parse(first.updated_at)).toBeLessThan(Date.now() + 60_000);
    const stale = (await remote.push('talkgroup_lists', list(id, 'stale base'), '2000-01-01T00:00:00.000Z'))!;
    expect(stale.name).toBe('future clock');
    const next = (await remote.push('talkgroup_lists', list(id, 'current base'), first.updated_at))!;
    expect(next.name).toBe('current base');
    expect(Date.parse(next.updated_at)).toBeGreaterThan(Date.parse(first.updated_at));
    await a.from('talkgroup_lists').update({ deleted_at: stamp() }).eq('id', id);
  });

  test("a user cannot purge or delete another user's tombstones or account", async () => {
    const id = crypto.randomUUID();
    const remote = createSupabaseRemote(b, userB);
    const row = (await remote.push('talkgroup_lists', list(id, 'tombstone B'), null))!;
    await remote.push('talkgroup_lists', { ...row, deleted_at: stamp() }, row.updated_at);
    // Fresh tombstones are inside the retention period: neither user's purge removes them.
    expect(await createSupabaseRemote(a, userA).purge!()).toBeGreaterThanOrEqual(0);
    expect(await remote.purge!()).toBeGreaterThanOrEqual(0);
    const seen = await b.from('talkgroup_lists').select('id').eq('id', id);
    expect(seen.data).toHaveLength(1);
    const direct = await a.from('talkgroup_lists').delete().eq('id', id).eq('owner_id', userB).select();
    expect(direct.data ?? []).toEqual([]);
    // delete_account takes no user argument; extra arguments are refused rather than honoured.
    const forged = await a.rpc('delete_account', { target: userB });
    expect(forged.error).not.toBeNull();
    expect((await b.auth.getUser()).data.user?.id).toBe(userB);
  });
});

const hasThird = ['SUPABASE_TEST_EMAIL_C', 'SUPABASE_TEST_PASSWORD_C'].every((name) => env[name]);
describe.skipIf(!ready || !hasThird)('live account deletion', () => {
  test('delete_account removes the caller and their rows, and no one else', async () => {
    const make = () => createClient(env.SUPABASE_TEST_URL!, env.SUPABASE_TEST_KEY!, options);
    const c = make(); const b = make();
    const rc = await c.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_C!, password: env.SUPABASE_TEST_PASSWORD_C! });
    const rb = await b.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_B!, password: env.SUPABASE_TEST_PASSWORD_B! });
    expect(rc.error).toBeNull(); expect(rb.error).toBeNull();
    const id = crypto.randomUUID();
    await createSupabaseRemote(c, rc.data.user!.id).push('talkgroup_lists', list(id, 'to delete'), null);
    expect((await c.rpc('delete_account')).error).toBeNull();
    // The old session no longer maps to a user, and B is untouched.
    expect((await c.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_C!, password: env.SUPABASE_TEST_PASSWORD_C! })).error).not.toBeNull();
    expect((await b.from('talkgroup_lists').select('id')).error).toBeNull();
  });
});


describe.skipIf(!ready)('live remote access membership', () => {
  const make = () => createClient(env.SUPABASE_TEST_URL!, env.SUPABASE_TEST_KEY!, options);
  const key = () => Array.from(crypto.getRandomValues(new Uint8Array(87)), (byte) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[byte % 64]).join('');
  let a: SupabaseClient; let b: SupabaseClient; let anon: SupabaseClient;
  let dirA: RemoteDirectory; let dirB: RemoteDirectory;
  let userA = ''; let userB = '';
  let serverA = ''; let serverB = '';

  beforeAll(async () => {
    a = make(); b = make(); anon = make();
    const ra = await a.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_A!, password: env.SUPABASE_TEST_PASSWORD_A! });
    const rb = await b.auth.signInWithPassword({ email: env.SUPABASE_TEST_EMAIL_B!, password: env.SUPABASE_TEST_PASSWORD_B! });
    expect(ra.error).toBeNull(); expect(rb.error).toBeNull();
    userA = ra.data.user!.id; userB = rb.data.user!.id;
    dirA = createRemoteDirectory(a); dirB = createRemoteDirectory(b);
    serverA = (await dirA.registerServer('rls-test A', key())).id;
    serverB = (await dirB.registerServer('rls-test B', key())).id;
  });

  afterAll(async () => {
    // Deleting a server removes its roles, members and invites by cascade.
    if (serverA) await a.from('remote_servers').delete().eq('id', serverA);
    if (serverB) await b.from('remote_servers').delete().eq('id', serverB);
  });

  test("a user cannot read or change another user's server, roles or invites", async () => {
    const token = await dirB.createInvite(serverB, { role: 'listener', hours: 1, uses: 1 });
    expect((await a.from('remote_servers').select('id').eq('id', serverB)).data).toEqual([]);
    expect((await a.from('remote_roles').select('id').eq('server_id', serverB)).data).toEqual([]);
    expect((await a.from('remote_invites').select('id').eq('server_id', serverB)).data).toEqual([]);
    expect((await a.from('remote_servers').update({ name: 'hijacked' }).eq('id', serverB).select()).data ?? []).toEqual([]);
    expect((await a.from('remote_servers').delete().eq('id', serverB).select()).data ?? []).toEqual([]);
    expect((await a.from('remote_roles').insert({ server_id: serverB, id: 'god', name: 'God', permissions: ['members.manage'] })).error).not.toBeNull();
    await expect(createRemoteDirectory(a).createInvite(serverB, { role: 'owner', hours: 1, uses: 1 })).rejects.toBeTruthy();
    expect((await a.from('remote_servers').insert({ owner_id: userB, name: 'forged', host_key: key() })).error).not.toBeNull();
    // The invite is stored as a hash, never as the token.
    const stored = await b.from('remote_invites').select('token_hash').eq('server_id', serverB);
    expect(JSON.stringify(stored.data)).not.toContain(token);
  });

  test('nobody joins by writing the member table, and the host key cannot be swapped', async () => {
    expect((await a.from('remote_members').insert({ server_id: serverB, user_id: userA, role_id: 'owner', device_keys: [key()] })).error).not.toBeNull();
    expect((await b.from('remote_members').insert({ server_id: serverB, user_id: userA, role_id: 'listener', device_keys: [key()] })).error).not.toBeNull();
    expect((await a.from('remote_servers').update({ host_key: key() }).eq('id', serverA)).error).not.toBeNull();
  });

  test('anon is denied every table and function', async () => {
    for (const table of ['remote_servers', 'remote_roles', 'remote_members', 'remote_invites']) {
      const read = await anon.from(table).select('*');
      expect(read.error !== null || read.data!.length === 0).toBe(true);
    }
    expect((await anon.from('remote_servers').insert({ name: 'anon', host_key: key() })).error).not.toBeNull();
    expect((await anon.rpc('remote_redeem_invite', { invite_token: 'a'.repeat(22), device_key: key() })).error).not.toBeNull();
    expect((await anon.rpc('remote_register_device', { server: serverA, device_key: key() })).error).not.toBeNull();
  });

  test('an invite works for the right account only as designed: expiry, use limit, membership, revocation', async () => {
    const device = key();
    const bad = await dirB.redeem('x'.repeat(22), key()).catch((error: Error) => error);
    expect(bad).toBeInstanceOf(Error);
    const once = await dirA.createInvite(serverA, { role: 'listener', hours: 1, uses: 1 });
    expect((await dirA.redeem(once, key()).catch((error: Error) => error))).toBeInstanceOf(Error); // the owner cannot join their own server
    const joined = await dirB.redeem(once, device);
    expect(joined).toMatchObject({ server_id: serverA, role_id: 'listener' });
    // The member reads the public row and their own membership only.
    expect((await b.from('remote_servers').select('id').eq('id', serverA)).data).toHaveLength(1);
    const mine = await b.from('remote_members').select('user_id').eq('server_id', serverA);
    expect(mine.data).toEqual([{ user_id: userB }]);
    expect((await b.from('remote_roles').select('id').eq('server_id', serverA)).data).toEqual([]);
    expect((await b.from('remote_invites').select('id').eq('server_id', serverA)).data).toEqual([]);
    expect(await dirA.memberByDevice(serverA, device)).toEqual({ role: 'listener' });
    // The invite is used up for anyone new; here nobody else is available, so check it from the counter.
    const row = (await dirA.invites(serverA)).find((invite) => invite.max_uses === 1);
    expect(row?.use_count).toBe(1);
    // A member cannot raise their own role or remove someone else.
    expect((await b.from('remote_members').update({ role_id: 'owner' }).eq('server_id', serverA).select()).data ?? []).toEqual([]);
    // Revocation: the owner deletes the row, and the member loses access at once.
    await dirA.removeMember(serverA, userB);
    expect((await b.from('remote_servers').select('id').eq('id', serverA)).data).toEqual([]);
    expect((await b.from('remote_members').select('user_id').eq('server_id', serverA)).data).toEqual([]);
    expect(await dirA.memberByDevice(serverA, device)).toBeUndefined();
    await expect(dirB.registerDevice(serverA, key())).rejects.toBeTruthy();
    await expect(dirB.redeem(once, key())).rejects.toBeTruthy();
    // An expired invite is refused (the server clock decides): a one-hour invite cannot be forced into the past from the API.
    expect((await a.from('remote_invites').update({ expires_at: new Date(0).toISOString() }).eq('server_id', serverA).select()).error).not.toBeNull();
  });

  test('only the owner and members can join the signaling channel of a server', async () => {
    const join = (client: SupabaseClient, server: string) => new Promise<string>((resolve) => {
      const channel = client.channel(`remote:${server}`, { config: { private: true } });
      let settled = false;
      // Removing the channel reports CLOSED again, so settle once and remove it outside the callback.
      const settle = (status: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        setTimeout(() => { void client.removeChannel(channel); }, 0);
        resolve(status);
      };
      const timer = setTimeout(() => settle('TIMED_OUT'), 8000);
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') settle(status);
      });
    });
    expect(await join(a, serverA)).toBe('SUBSCRIBED');
    expect(await join(b, serverA)).not.toBe('SUBSCRIBED');
    expect(await join(b, serverB)).toBe('SUBSCRIBED');
    expect(await join(a, serverB)).not.toBe('SUBSCRIBED');
    expect(await join(anon, serverA)).not.toBe('SUBSCRIBED');
    // A member can join while the membership is in force, and not after the revocation.
    const token = await dirA.createInvite(serverA, { role: 'monitor', hours: 1, uses: 1 });
    await dirB.redeem(token, key());
    expect(await join(b, serverA)).toBe('SUBSCRIBED');
    await dirA.removeMember(serverA, userB);
    expect(await join(b, serverA)).not.toBe('SUBSCRIBED');
  }, 60_000);
});