// SPDX-License-Identifier: GPL-3.0-or-later
// Live row-level-security check. Skipped unless a dedicated test project and two confirmed test users are provided:
//   SUPABASE_TEST_URL, SUPABASE_TEST_KEY (publishable key),
//   SUPABASE_TEST_EMAIL_A, SUPABASE_TEST_PASSWORD_A, SUPABASE_TEST_EMAIL_B, SUPABASE_TEST_PASSWORD_B
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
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
    await createSupabaseRemote(a, userA).push('talkgroup_lists', list(idA, 'rls-test A'));
    await createSupabaseRemote(b, userB).push('talkgroup_lists', list(idB, 'rls-test B'));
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
    await expect(createSupabaseRemote(a, userB).push('talkgroup_lists', list(idB, 'hijacked'))).rejects.toBeTruthy();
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
  });
});
