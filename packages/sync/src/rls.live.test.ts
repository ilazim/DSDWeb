// SPDX-License-Identifier: GPL-3.0-or-later
// Live row-level-security check. Skipped unless a dedicated test project and two confirmed test users are provided:
//   SUPABASE_TEST_URL, SUPABASE_TEST_KEY (publishable key),
//   SUPABASE_TEST_EMAIL_A, SUPABASE_TEST_PASSWORD_A, SUPABASE_TEST_EMAIL_B, SUPABASE_TEST_PASSWORD_B
// Optional: SUPABASE_TEST_EMAIL_C and SUPABASE_TEST_PASSWORD_C, a third confirmed user that the account-deletion test destroys.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { buildDirectory } from '../../remote/src/directory';
import { inviteTokenHash, signDeviceClaim } from '../../remote/src/device-claim';
import { generateIdentity } from '../../remote/src/identity';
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
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const key = () => Array.from(crypto.getRandomValues(new Uint8Array(87)), (byte) => alphabet[byte % 64]).join('');
  // The database only checks the shape of a proof; the host verifies the signature (see the device-claim test below).
  const proof = () => Array.from(crypto.getRandomValues(new Uint8Array(86)), (byte) => alphabet[byte % 64]).join('');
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
    expect((await a.from('remote_members').insert({ server_id: serverB, user_id: userA, role_id: 'owner' })).error).not.toBeNull();
    expect((await b.from('remote_members').insert({ server_id: serverB, user_id: userA, role_id: 'listener' })).error).not.toBeNull();
    expect((await a.from('remote_devices').insert({ server_id: serverB, user_id: userA, device_key: key(), proof: proof() })).error).not.toBeNull();
    expect((await a.from('remote_servers').update({ host_key: key() }).eq('id', serverA)).error).not.toBeNull();
  });

  test('anon is denied every table and function', async () => {
    for (const table of ['remote_servers', 'remote_roles', 'remote_members', 'remote_invites', 'remote_devices']) {
      const read = await anon.from(table).select('*');
      expect(read.error !== null || read.data!.length === 0).toBe(true);
    }
    expect((await anon.from('remote_servers').insert({ name: 'anon', host_key: key() })).error).not.toBeNull();
    expect((await anon.rpc('remote_redeem_invite', { invite_token: 'a'.repeat(22), device_key: key(), device_proof: proof() })).error).not.toBeNull();
    expect((await anon.rpc('remote_register_device', { server: serverA, device_key: key(), device_proof: proof() })).error).not.toBeNull();
  });

  test('an invite works for the right account only as designed: expiry, use limit, membership, revocation', async () => {
    const device = key();
    const bad = await dirB.redeem('x'.repeat(22), key(), proof()).catch((error: Error) => error);
    expect(bad).toBeInstanceOf(Error);
    const once = await dirA.createInvite(serverA, { role: 'listener', hours: 1, uses: 1 });
    expect((await dirA.redeem(once, key(), proof()).catch((error: Error) => error))).toBeInstanceOf(Error); // the owner cannot join their own server
    const joined = await dirB.redeem(once, device, proof());
    expect(joined).toMatchObject({ server_id: serverA, role_id: 'listener' });
    // The member reads the public row and their own membership only.
    expect((await b.from('remote_servers').select('id').eq('id', serverA)).data).toHaveLength(1);
    const mine = await b.from('remote_members').select('user_id').eq('server_id', serverA);
    expect(mine.data).toEqual([{ user_id: userB }]);
    expect((await b.from('remote_roles').select('id').eq('server_id', serverA)).data).toEqual([]);
    expect((await b.from('remote_invites').select('id').eq('server_id', serverA)).data).toEqual([]);
    // The member sees only their own device rows; the owner sees every device of the server.
    expect((await b.from('remote_devices').select('device_key').eq('server_id', serverA)).data).toEqual([{ device_key: device }]);
    expect((await dirA.devices(serverA)).map((row) => row.device_key)).toEqual([device]);
    expect((await dirA.members(serverA)).map((row) => row.role_id)).toEqual(['listener']);
    // The invite is used up for anyone new; here nobody else is available, so check it from the counter.
    const row = (await dirA.invites(serverA)).find((invite) => invite.max_uses === 1);
    expect(row?.use_count).toBe(1);
    // A member cannot raise their own role or remove someone else.
    expect((await b.from('remote_members').update({ role_id: 'owner' }).eq('server_id', serverA).select()).data ?? []).toEqual([]);
    // Revocation: the owner deletes the row, and the member loses access at once.
    await dirA.removeMember(serverA, userB);
    expect((await b.from('remote_servers').select('id').eq('id', serverA)).data).toEqual([]);
    expect((await b.from('remote_members').select('user_id').eq('server_id', serverA)).data).toEqual([]);
    expect(await dirA.devices(serverA)).toEqual([]);
    expect((await b.from('remote_devices').select('device_key').eq('server_id', serverA)).data).toEqual([]);
    await expect(dirB.registerDevice(serverA, key(), proof())).rejects.toBeTruthy();
    await expect(dirB.redeem(once, key(), proof())).rejects.toBeTruthy();
    // An expired invite is refused (the server clock decides): a one-hour invite cannot be forced into the past from the API.
    expect((await a.from('remote_invites').update({ expires_at: new Date(0).toISOString() }).eq('server_id', serverA).select()).error).not.toBeNull();
  });

  test('a device key counts only for the account that proved it, even when another account registered it first', async () => {
    const device = await generateIdentity();
    const token = await dirA.createInvite(serverA, { role: 'listener', hours: 1, uses: 2 });
    const hash = await inviteTokenHash(token);
    // B redeems with a signature that is not made by the device key (B has no access to the private key), which the database
    // accepts by shape; the host then finds no valid holder. The real device redeems through its own account with a real proof.
    await dirB.redeem(token, device.publicKey, proof());
    let rows = await buildDirectory(await dirA.rows(serverA));
    expect(rows.find((entry) => entry.clientKey === device.publicKey)).toBeUndefined();
    await dirA.removeMember(serverA, userB);
    await dirB.redeem(token, device.publicKey, await signDeviceClaim(device, { kind: 'invite', tokenHash: hash }, userB));
    rows = await buildDirectory(await dirA.rows(serverA));
    expect(rows.find((entry) => entry.clientKey === device.publicKey)).toMatchObject({ userId: userB, role: 'listener' });
    // The same proof is worthless under another account: copying the key and the proof does not move the device.
    expect((await buildDirectory({ ...(await dirA.rows(serverA)), members: [{ user_id: userA, role_id: 'listener', expires_at: null }],
      devices: [{ user_id: userA, device_key: device.publicKey, proof: (await dirA.devices(serverA))[0]!.proof, claim: hash }] })).length).toBe(0);
    await dirA.removeMember(serverA, userB);
  });

  test('roles: built-in ones are read-only, custom ones follow the limits, and a member cannot read them', async () => {
    expect((await a.from('remote_roles').update({ permissions: ['members.manage'] }).eq('server_id', serverA).eq('id', 'listener').select()).data ?? []).toEqual([]);
    expect((await a.from('remote_roles').delete().eq('server_id', serverA).eq('id', 'feed').select()).data ?? []).toEqual([]);
    expect((await a.from('remote_roles').insert({ server_id: serverA, id: 'owner', name: 'x', permissions: [] })).error).not.toBeNull();
    await dirA.saveRole(serverA, { id: 'desk', name: 'Desk', permissions: ['live.view', 'audio.listen'], talkgroups: [100], mutedTalkgroups: [200], delaySeconds: 120 });
    await dirA.saveRole(serverA, { id: 'desk', name: 'Desk 2', permissions: ['live.view'], delaySeconds: 30 });
    expect((await dirA.roles(serverA)).find((role) => role.id === 'desk')).toMatchObject({ name: 'Desk 2', delay_seconds: 30 });
    await expect(dirA.saveRole(serverA, { id: 'slow', name: 'Slow', permissions: ['live.view'], delaySeconds: 121 })).rejects.toBeTruthy();
    await expect(dirA.saveRole(serverA, { id: 'odd', name: 'Odd', permissions: ['sudo'] })).rejects.toBeTruthy();
    await expect(dirB.saveRole(serverA, { id: 'mine', name: 'Mine', permissions: ['live.view'] })).rejects.toBeTruthy();
    expect((await b.from('remote_roles').select('id').eq('server_id', serverA)).data).toEqual([]);
    await dirA.deleteRole(serverA, 'desk');
  });

  test('signaling channels are per member: the owner and that member only, never another member or the old shared channel', async () => {
    const join = (client: SupabaseClient, topic: string) => new Promise<string>((resolve) => {
      const channel = client.channel(topic, { config: { private: true } });
      let settled = false;
      // Removing the channel reports CLOSED again (and recurses if done inside the callback), so settle once and remove it later.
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
    const topic = (server: string, user: string) => `remote:${server}:${user}`;
    // Before B is a member: the owner may use any member's topic, B none of A's server.
    expect(await join(a, topic(serverA, userB))).toBe('SUBSCRIBED');
    expect(await join(a, topic(serverA, userA))).toBe('SUBSCRIBED');
    expect(await join(b, topic(serverA, userB))).not.toBe('SUBSCRIBED');
    expect(await join(b, topic(serverB, userB))).toBe('SUBSCRIBED');
    expect(await join(a, topic(serverB, userB))).not.toBe('SUBSCRIBED');
    expect(await join(anon, topic(serverA, userB))).not.toBe('SUBSCRIBED');
    // The old shared channel of a server is closed to everyone.
    expect(await join(a, `remote:${serverA}`)).not.toBe('SUBSCRIBED');
    // A member joins their own channel while the membership is in force, never the owner's or the shared one, and not after revocation.
    const token = await dirA.createInvite(serverA, { role: 'monitor', hours: 1, uses: 1 });
    await dirB.redeem(token, key(), proof());
    expect(await join(b, topic(serverA, userB))).toBe('SUBSCRIBED');
    expect(await join(b, topic(serverA, userA))).not.toBe('SUBSCRIBED');
    expect(await join(b, `remote:${serverA}`)).not.toBe('SUBSCRIBED');
    await dirA.removeMember(serverA, userB);
    expect(await join(b, topic(serverA, userB))).not.toBe('SUBSCRIBED');
  }, 90_000);
});