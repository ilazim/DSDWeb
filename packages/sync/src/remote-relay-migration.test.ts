// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { generateIdentity } from '../../remote/src/identity';
import { openRemoteTestDatabase } from '../test/remote-database';
import type { RemoteRelayCredentials } from './remote-directory';

const owner = 'o'.repeat(43);
const otherOwner = 'p'.repeat(43);
const guest = 'g'.repeat(43);
const spare = 's'.repeat(43);
const secret = 't'.repeat(43);
const relayMigration = '20261219000700_remote_relay.sql';

async function setupRelay(guestSeconds: number | null = null) {
  const db = await openRemoteTestDatabase(relayMigration);
  const as = (role: 'anon' | 'authenticated' | 'service_role') => db.exec(`set role ${role}`);
  const root = () => db.exec('reset role');
  const rpc = async <T = unknown>(name: string, ...params: unknown[]) => (await db.query<{ result: T }>(
    `select public.${name}(${params.map((_, index) => `$${index + 1}`).join(', ')}) as result`, params,
  )).rows[0].result;
  try {
    const [host, device, secondDevice] = await Promise.all(Array.from({ length: 3 }, () => generateIdentity()));
    await as('anon');
    const register = (credential: string) => rpc<{ id: string }>('remote_host_register', credential, host.publicKey, 'Relay test');
    const { id } = await register(owner);
    const { id: otherId } = await register(otherOwner); // Same public identity does not confer receiver ownership.
    const add = async (receiver: string, hostCredential: string, credential: string, deviceKey: string, guestSeconds: number | null = null) => {
      const token = credential.slice(0, 22);
      const hash = createHash('sha256').update(token).digest();
      await rpc('remote_host_create_invite_with_policy', receiver, hostCredential, 'listener', hash, null, 1, guestSeconds, null, null);
      const access = await rpc<{ expires_at: string | null }>('remote_claim_invite', token, host.publicKey, deviceKey, credential);
      const state = await rpc<{ grants: { id: string; invite_id: string }[] }>('remote_host_state', receiver, hostCredential);
      return { ...state.grants[0], expiresAt: access.expires_at };
    };
    const grant = await add(id, owner, guest, device.publicKey, guestSeconds);
    const otherGrant = await add(otherId, otherOwner, spare, secondDevice.publicKey);
    await root();
    await db.exec('create schema extensions; create extension pgcrypto with schema extensions');
    const sql = readFileSync(new URL(`../../../supabase/migrations/${relayMigration}`, import.meta.url), 'utf8');
    await db.transaction((tx) => tx.exec(sql));
    await as('anon');
    return { db, as, root, rpc, grant, otherGrant, id, otherId,
      client: (credential = guest, receiver = id) => rpc<RemoteRelayCredentials | null>('remote_invite_relay_credentials', receiver, credential),
      host: (credential = owner, receiver = id, grantId = grant.id) =>
        rpc<RemoteRelayCredentials | null>('remote_host_relay_credentials', receiver, credential, grantId),
      configure: () => db.query('insert into remote_relay_private.config (hostname, auth_secret) values ($1, $2)', ['relay.example.test', secret]),
      approve: (receiver = id) => db.query('insert into remote_relay_private.receivers (server_id) values ($1)', [receiver]),
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}

test('one relay migration preserves existing grants and only issues to an approved receiver’s owner or current invite', async () => {
  const { db, as, root, rpc, id, grant, otherGrant, otherId, host, client, configure, approve } = await setupRelay(900);
  try {
    expect(await host()).toBeNull();
    expect(await client()).toBeNull();
    await root();
    expect((await db.query('select 1 from remote_relay_private.receivers')).rows).toEqual([]);
    await configure();
    await as('anon');
    expect(await client()).toBeNull();
    expect(await host()).toBeNull();
    await root();
    await approve();
    const deadline = Math.floor(Date.parse(grant.expiresAt!) / 1000);

    for (const role of ['anon', 'authenticated', 'service_role'] as const) {
      await as(role);
      await expect(db.query('select * from remote_relay_private.config')).rejects.toThrow(/permission denied/);
      await expect(db.query('insert into remote_relay_private.receivers (server_id) values ($1)', [otherId])).rejects.toThrow(/permission denied/);
      await expect(rpc('remote_mint_relay', id, grant.id, false)).rejects.toThrow(/permission denied/);
    }
    await expect(client()).rejects.toThrow(/permission denied/);
    await as('anon');
    expect(await client(guest.slice(0, 22))).toBeNull(); // The invite token, on its own, is not a grant credential.
    expect(await client(owner)).toBeNull();
    expect(await client(guest, otherId)).toBeNull();
    expect(await client(spare, id)).toBeNull();
    expect(await client(spare, otherId)).toBeNull();
    await expect(host(otherOwner)).rejects.toThrow(/Not the receiver owner/);
    await expect(host(guest)).rejects.toThrow(/Not the receiver owner/);
    expect(await host(owner, id, otherGrant.id)).toBeNull();

    const [hostTurn, clientTurn] = [await host(), await client()];
    for (const turn of [hostTurn, clientTurn]) {
      expect(turn?.urls).toEqual(['turn:relay.example.test:3478?transport=udp', 'turns:relay.example.test:5349?transport=tcp']);
      expect(turn?.username).toMatch(new RegExp(`^${deadline}:[a-f0-9]{64}$`));
      expect(turn?.credential).toBe(createHmac('sha1', secret).update(turn!.username).digest('base64'));
      expect(JSON.stringify(turn)).not.toContain(grant.id);
    }
    expect(hostTurn?.username).not.toBe(clientTurn?.username);
    await rpc('remote_host_revoke_device', id, owner, grant.id);
    expect(await client()).toBeNull();
    expect(await host()).toBeNull();
  } finally { await db.close(); }
}, 20_000);

test('TURN minting has per-side and receiver budgets, and stops at the grant or operator deadline', async () => {
  const { db, as, root, rpc, id, grant, client, host, configure, approve } = await setupRelay();
  try {
    await root();
    await configure();
    await approve();
    await as('anon');
    const start = Math.floor(Date.now() / 1000);
    const first = await client();
    const expiry = Number(first?.username.split(':')[0]);
    expect(expiry - start).toBeGreaterThanOrEqual(3600);
    expect(expiry - start).toBeLessThan(3610);
    for (let i = 1; i < 12; i++) expect(await client()).not.toBeNull();
    expect(await client()).toBeNull();
    expect(await host()).not.toBeNull();

    await root();
    await db.exec('update remote_relay_private.grant_budget set hour_bucket = hour_bucket - 1');
    await db.exec('update remote_relay_private.receivers set issued = 120');
    await as('anon');
    expect(await host()).toBeNull();
    expect(await client()).toBeNull();

    await root();
    const [{ deadline }] = (await db.query<{ deadline: number }>(`update remote_relay_private.receivers
      set hour_bucket = hour_bucket - 1, expires_at = date_trunc('second', now() + interval '2 minutes')
      returning extract(epoch from expires_at)::integer as deadline`)).rows;
    await as('anon');
    expect((await client())?.username).toMatch(new RegExp(`^${deadline}:`));
    await root();
    await db.query(`update public.remote_invite_grants set expires_at = now() - interval '1 second' where id = $1`, [grant.id]);
    await as('anon');
    expect(await client()).toBeNull();
    expect(await host()).toBeNull();
    await root();
    await db.query('update public.remote_invite_grants set expires_at = null where id = $1', [grant.id]);
    await db.exec(`update remote_relay_private.receivers set expires_at = now() - interval '1 second'`);
    await as('anon');
    expect(await host()).toBeNull();
    expect(await client()).toBeNull();
    await root();
    await db.exec('delete from remote_relay_private.receivers');
    await as('anon');
    expect(await host()).toBeNull();
    expect(await client()).toBeNull();
    await root();
    await approve();
    await as('anon');
    await rpc('remote_host_delete_invite', id, owner, grant.invite_id);
    expect(await client()).toBeNull();
    expect(await host()).toBeNull();
    await root();
    expect((await db.query('select * from remote_relay_private.grant_budget')).rows).toEqual([]);
  } finally { await db.close(); }
}, 20_000);
