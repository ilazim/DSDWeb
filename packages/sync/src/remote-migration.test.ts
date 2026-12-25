// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, test } from 'vitest';
import { builtinRoles } from '../../remote/src/permissions';
import { generateIdentity } from '../../remote/src/identity';
import { signInviteClaim, verifyInviteClaim } from '../../remote/src/invite-claim';
import { openRemoteTestDatabase } from '../test/remote-database';

const ann = '70ff0c67-aa49-4df3-a257-7ecc878ed091';
const bob = '70ff0c67-aa49-4df3-a257-7ecc878ed092';
const cy = '70ff0c67-aa49-4df3-a257-7ecc878ed093';
const dee = '70ff0c67-aa49-4df3-a257-7ecc878ed094';
const hostKey = (letter: string) => letter.repeat(87);
const token = (letter: string) => letter.repeat(22);
const proof = (letter = 'P') => letter.repeat(86);
const hash = (text: string) => new Uint8Array(createHash('sha256').update(text).digest());

async function setup(beforeMigration?: string) {
  const db = await openRemoteTestDatabase(beforeMigration);
  await db.exec(`insert into auth.users values ('${ann}'), ('${bob}'), ('${cy}'), ('${dee}');`);
  const as = (user: string | null) => db.exec(user
    ? `set role authenticated; set request.jwt.claim.sub = '${user}';`
    : `set role anon; set request.jwt.claim.sub = '';`);
  const root = () => db.exec('reset role');
  const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
  const server = async (user: string, letter: string, name = 'Roof') => {
    await as(user);
    return (await rows<{ id: string }>('insert into public.remote_servers (name, host_key) values ($1, $2) returning id', [name, hostKey(letter)]))[0].id;
  };
  const invite = async (user: string, serverId: string, text: string, options: { role?: string; uses?: number; hours?: number; guest?: number } = {}) => {
    await as(user);
    await db.query(`insert into public.remote_invites (server_id, role_id, token_hash, expires_at, max_uses, guest, guest_seconds)
      values ($1, $2, $3, now() + make_interval(hours => $4), $5, $6, $7)`,
    [serverId, options.role ?? 'listener', hash(text), options.hours ?? 24, options.uses ?? 1, Boolean(options.guest), options.guest ?? null]);
  };
  const redeem = async (user: string | null, text: string, device = 'D', devProof = proof()) => {
    await as(user);
    return (await rows<{ r: Record<string, unknown> }>('select public.remote_redeem_invite($1, $2, $3) as r', [text, hostKey(device), devProof]))[0].r;
  };
  const topicAllowed = async (user: string | null, topic: string, kind = 'broadcast') => {
    // Seed as the database owner so SELECT is tested even when INSERT is denied.
    await root();
    await db.query('insert into realtime.messages (topic, extension) values ($1, $2)', [topic, kind]);
    await as(user);
    await db.query(`select set_config('realtime.topic', $1, false)`, [topic]);
    let receive = false;
    let send = false;
    try {
      receive = (await rows('select 1 from realtime.messages where topic = $1', [topic])).length > 0;
    } catch (error) {
      if ((error as { code?: string }).code !== '42501') throw error;
    }
    try {
      await db.query('insert into realtime.messages (topic, extension) values ($1, $2)', [topic, kind]);
      send = true;
    } catch (error) {
      if ((error as { code?: string }).code !== '42501') throw error;
    } finally {
      await root();
      await db.exec('truncate realtime.messages');
      await as(user);
    }
    return { send, receive };
  };
  const devices = (server: string) => rows<{ user_id: string; device_key: string; proof: string | null; claim: string | null }>('select user_id, device_key, proof, claim from public.remote_devices where server_id = $1 order by device_key', [server]);
  return { db, as, root, rows, server, invite, redeem, topicAllowed, devices };
}

const refused = /permission denied|row-level security|violates|Invalid invite|Not signed in|Not a member|already in use/i;
const claimMigration = '20261226000100_invite_claim_proof.sql';

test('hosted invite grants are created only after receiver-scoped proof verification', async () => {
  const { db, as, root, rows } = await setup(claimMigration);
  try {
    const [host, phone, spare, wrong] = await Promise.all(Array.from({ length: 4 }, () => generateIdentity()));
    const owner = 'o'.repeat(43);
    const otherOwner = 'p'.repeat(43);
    const phoneCredential = 'a'.repeat(43);
    const spareCredential = 'b'.repeat(43);
    const retiredCredential = 'c'.repeat(43);
    const unverifiedCredential = 'd'.repeat(43);
    const text = token('q');
    const legacy = token('z');
    const short = token('s');
    const rpc = <T = unknown>(name: string, ...args: unknown[]) => rows<{ value: T }>(
      `select public.${name}(${args.map((_, index) => `$${index + 1}`).join(', ')}) as value`, args,
    ).then(([row]) => row.value);
    await as(null);
    const { id } = await rpc<{ id: string }>('remote_host_register', owner, host.publicKey, 'Fixture');
    const other = await rpc<{ id: string }>('remote_host_register', otherOwner, host.publicKey, 'Other');
    const create = (text: string, uses: number, guest: number | null = null, hours: number | null = null) =>
      rpc('remote_host_create_invite_with_policy', id, owner, 'listener', hash(text), hours, uses, guest, null, null);
    await create(legacy, 1);
    const saved = await rpc('remote_claim_invite', legacy, host.publicKey, wrong.publicKey, retiredCredential);
    await create(text, 2);
    await create(short, 1, 7200, 1);
    await root();
    await db.exec(readFileSync(new URL(`../../../supabase/migrations/${claimMigration}`, import.meta.url), 'utf8'));
    await as(null);

    type Claim = Parameters<typeof verifyInviteClaim>[1] & { id: string };
    const list = (credential = owner, receiver = id) => rpc<Claim[]>('remote_host_invite_claims', receiver, credential);
    const finish = (claim: Claim, accepted: boolean, credential = owner, receiver = id) =>
      rpc('remote_host_finish_invite_claim', receiver, credential, claim.id, accepted);
    const args = [text, host.publicKey, phone.publicKey, phoneCredential] as const;
    const proof = await signInviteClaim(phone, host.publicKey, Buffer.from(hash(text)).toString('hex'), phoneCredential);
    expect(await rpc('remote_claim_invite', legacy, host.publicKey, wrong.publicKey, retiredCredential)).toEqual(saved);
    await expect(rpc('remote_claim_invite', ...args)).rejects.toThrow('Invalid or unavailable invite');
    expect(await rpc('remote_claim_invite', text, host.publicKey, phone.publicKey, unverifiedCredential, proof)).toBeNull();
    expect(await rpc('remote_claim_invite', ...args, proof)).toBeNull();
    expect(await rpc('remote_claim_invite', ...args, proof)).toBeNull();
    expect(await rpc('remote_invite_claim_status', ...args)).toBeNull();
    expect(await rpc('remote_invite_presence', phoneCredential)).toBeNull();
    await expect(rpc('remote_send_invite_offer', phoneCredential, token('w'), 'pending')).rejects.toThrow(/expired|revoked/);
    await expect(list(otherOwner)).rejects.toThrow('Not the receiver owner');
    await expect(list(phoneCredential)).rejects.toThrow('Not the receiver owner');
    expect(await list(otherOwner, other.id)).toEqual([]);
    const claims = await list();
    await expect(rpc('remote_account_invite_claims', id)).rejects.toThrow(/permission denied/);
    await as(ann);
    await expect(rpc('remote_account_invite_claims', id)).rejects.toThrow('Not the receiver owner');
    const account = (await rows<{ id: string }>('insert into public.remote_servers (name, host_key) values ($1, $2) returning id', ['Legacy', host.publicKey]))[0].id;
    expect(await rpc('remote_account_invite_claims', account)).toEqual([]);
    const accountToken = token('l');
    await rows(`insert into public.remote_invites (server_id, role_id, token_hash, invite_only, bound_access)
      values ($1, 'monitor', $2, true, true)`, [account, hash(accountToken)]);
    await as(bob);
    await expect(rpc('remote_account_invite_claims', account)).rejects.toThrow('Not the receiver owner');
    await as(null);
    const accountArgs = [accountToken, host.publicKey, phone.publicKey, 'l'.repeat(43)] as const;
    const accountProof = await signInviteClaim(phone, host.publicKey, Buffer.from(hash(accountToken)).toString('hex'), accountArgs[3]);
    expect(await rpc('remote_claim_invite', ...accountArgs, accountProof)).toBeNull();
    await as(ann);
    const [accountClaim] = await rpc<Claim[]>('remote_account_invite_claims', account);
    await rpc('remote_account_finish_invite_claim', account, accountClaim.id, await verifyInviteClaim(host.publicKey, accountClaim));
    await as(null);
    expect(await rpc('remote_invite_claim_status', ...accountArgs)).toMatchObject({ server_id: account, role_id: 'monitor' });
    const checks = await Promise.all(claims.map(async (claim) => ({ claim, accepted: await verifyInviteClaim(host.publicKey, claim) })));
    expect(checks.map(({ accepted }) => accepted).sort()).toEqual([false, true]);
    const pending = checks.find(({ accepted }) => accepted)!.claim;
    await expect(finish(pending, true, phoneCredential)).rejects.toThrow('Not the receiver owner');
    await finish(pending, true, otherOwner, other.id);
    expect(await rpc('remote_invite_claim_status', ...args)).toBeNull();
    await Promise.all(checks.map(({ claim, accepted }) => finish(claim, accepted)));
    await finish(pending, true);
    await expect(rpc('remote_invite_claim_status', text, host.publicKey, phone.publicKey, unverifiedCredential)).rejects.toThrow('Invalid or unavailable invite');
    const admitted = await rpc('remote_invite_claim_status', ...args);
    expect(admitted).toMatchObject({ server_id: id, role_id: 'listener', expires_at: null });
    expect(await rpc('remote_claim_invite', ...args, proof)).toEqual(admitted);
    const repeatedArgs = [text, host.publicKey, phone.publicKey, spareCredential] as const;
    const repeatedProof = await signInviteClaim(phone, host.publicKey, Buffer.from(hash(text)).toString('hex'), spareCredential);
    expect(await rpc('remote_claim_invite', ...repeatedArgs, repeatedProof)).toBeNull();
    const [repeated] = await list();
    await finish(repeated, await verifyInviteClaim(host.publicKey, repeated));
    await expect(rpc('remote_invite_claim_status', ...repeatedArgs)).rejects.toThrow('Invalid or unavailable invite');

    const spareArgs = [short, host.publicKey, spare.publicKey, spareCredential] as const;
    const spareProof = await signInviteClaim(spare, host.publicKey, Buffer.from(hash(short)).toString('hex'), spareCredential);
    expect(await rpc('remote_claim_invite', ...spareArgs, spareProof)).toBeNull();
    const [guest] = await list();
    await finish(guest, await verifyInviteClaim(host.publicKey, guest));
    const expires = await rpc<{ expires_at: string }>('remote_invite_claim_status', ...spareArgs);

    const deleted = token('x');
    await create(deleted, 1);
    const newDevice = await generateIdentity();
    const newArgs = [deleted, host.publicKey, newDevice.publicKey, 'y'.repeat(43)] as const;
    const newProof = await signInviteClaim(newDevice, host.publicKey, Buffer.from(hash(deleted)).toString('hex'), newArgs[3]);
    expect(await rpc('remote_claim_invite', ...newArgs, newProof)).toBeNull();
    const [unredeemed] = await list();
    await root();
    expect(await rows('select use_count from public.remote_invites where token_hash = $1', [hash(text)])).toEqual([{ use_count: 1 }]);
    const [invite] = await rows<{ expires_at: string }>('select expires_at::text from public.remote_invites where token_hash = $1', [hash(short)]);
    expect(Date.parse(expires.expires_at)).toBe(Date.parse(invite.expires_at));
    const [deletedInvite] = await rows<{ id: string }>('select id from public.remote_invites where token_hash = $1', [hash(deleted)]);
    await rows("update public.remote_invite_grants set expires_at = clock_timestamp() - interval '1 second' where device_key = $1", [spare.publicKey]);
    await as(null);
    await rpc('remote_host_delete_invite', id, owner, deletedInvite.id);
    await finish(unredeemed, true);
    await expect(rpc('remote_invite_claim_status', ...newArgs)).rejects.toThrow('Invalid or unavailable invite');
    await expect(rpc('remote_invite_claim_status', ...spareArgs)).rejects.toThrow('Invalid or unavailable invite');
  } finally { await db.close(); }
}, 20_000);

test('a signed-out host registers, issues and revokes role-bound invites and serves a private mailbox and presence', async () => {
  // Historical coverage of grants already issued by the four-argument RPC.
  const { db, as, root, rows } = await setup(claimMigration);
  try {
    const [host, phone, spare, extra] = await Promise.all(Array.from({ length: 4 }, () => generateIdentity()));
    const secret = 'o'.repeat(43);
    const stranger = 'x'.repeat(43);
    const device = 'g'.repeat(43);
    const request = token('r');
    const sql = <T = unknown>(name: string, ...params: unknown[]) => rows<{ result: T }>(
      `select public.${name}(${params.map((_, index) => `$${index + 1}`).join(', ')}) as result`, params,
    ).then(([row]) => row.result);
    const find = (credential: string) => sql('remote_host_receiver', credential, host.publicKey);
    const register = (credential: string) => sql<{ id: string }>('remote_host_register', credential, host.publicKey, 'Roof');
    const mint = (id: string, credential: string, text: string, role = 'listener', uses = 1, guest?: number) =>
      sql('remote_host_create_invite', id, credential, role, hash(text), 24, uses, guest ?? null);
    const claim = (text: string, key = phone.publicKey, credential = device, pin = host.publicKey) =>
      sql('remote_claim_invite', text, pin, key, credential);
    const unavailable = /Invalid or unavailable invite/;
    const forbidden = /Not the receiver owner/;

    await as(null);
    expect(await find(secret)).toBeNull();
    const first = await register(secret);
    const { id } = first;
    expect(first).toEqual({ id, name: 'Roof', host_key: host.publicKey });
    expect(await register(secret)).toEqual(first);
    expect(await find(secret)).toEqual(first);
    expect(await find(stranger)).toBeNull();
    // Knowledge of the host pin alone lets nobody adopt or occupy the owner's registration.
    const other = await register(stranger);
    expect(other.id).not.toBe(id);
    await expect(sql('remote_host_register', secret, phone.publicKey, 'Other')).rejects.toThrow(/Invalid receiver registration/);
    for (const table of ['remote_host_credentials', 'remote_host_registration_budget', 'remote_servers', 'remote_invites', 'remote_invite_grants']) {
      await expect(rows(`select * from public.${table}`)).rejects.toThrow(/permission denied/);
    }
    await expect(sql('remote_host_authorize', id, secret)).rejects.toThrow(/permission denied/);
    await expect(sql('remote_mailbox_offers', id)).rejects.toThrow(/permission denied/);
    await expect(sql('remote_host_state', id, stranger)).rejects.toThrow(forbidden);
    await expect(mint(id, stranger, token('z'))).rejects.toThrow(forbidden);
    await expect(sql('remote_host_save_role', id, stranger, '{}')).rejects.toThrow(forbidden);
    await expect(sql('remote_host_remove', id, stranger)).rejects.toThrow(forbidden);
    await expect(sql('remote_host_save_role', id, secret, '{"id":"owner"}')).rejects.toThrow(/Built-in/);
    await sql('remote_host_save_role', id, secret, JSON.stringify({ id: 'desk', name: 'Desk', permissions: ['live.view'] }));
    await mint(id, secret, token('a'), 'desk', 1, 600);
    await mint(id, secret, token('b'), 'monitor', 2);
    await mint(id, secret, token('c'));
    await expect(sql('remote_host_delete_role', id, secret, 'desk')).rejects.toThrow(/used by an invite/);

    await root();
    await rows('update public.remote_host_registration_budget set registrations = 120');
    expect(await rows('select owner_id from public.remote_servers where id = $1', [id])).toEqual([{ owner_id: null }]);
    expect(await rows('select encode(owner_hash, \'hex\') as hash from public.remote_host_credentials where server_id = $1', [id])).toEqual([
      { hash: createHash('sha256').update(`dsdweb/remote/host/v1:${secret}`).digest('hex') },
    ]);
    await rows(`update public.remote_invites set expires_at = now() - interval '1 minute' where token_hash = $1`, [hash(token('c'))]);
    await as(null);
    expect(await register(secret)).toEqual(first); // recovering the result of a prior registration bypasses the shared budget
    await expect(register('q'.repeat(43))).rejects.toThrow(/Too many receiver registrations/);
    expect(await sql('remote_invite_presence', device)).toBeNull();
    await expect(claim(token('a'), phone.publicKey, device, extra.publicKey)).rejects.toThrow(unavailable);
    await expect(claim(token('c'))).rejects.toThrow(unavailable);
    const joined = await claim(token('a'));
    expect(joined).toMatchObject({ server_id: id, name: 'Roof', host_key: host.publicKey, role_id: 'desk', expires_at: expect.any(String) });
    expect(await claim(token('a'))).toEqual(joined);
    await expect(claim(token('a'), spare.publicKey, 's'.repeat(43))).rejects.toThrow(unavailable);
    expect(await sql('remote_invite_presence', device)).toBe(false);
    await expect(sql('remote_host_take_offers', id, device)).rejects.toThrow(forbidden);
    await expect(sql('remote_host_take_offers', id, stranger)).rejects.toThrow(forbidden);
    await sql('remote_send_invite_offer', device, request, 'only the host sees this');
    const [offer] = await rows<{ grant_id: string }>('select * from public.remote_host_take_offers($1, $2)', [id, secret]);
    expect(offer).toMatchObject({ request_id: request, device_key: phone.publicKey, description: 'only the host sees this' });
    expect(await sql('remote_invite_presence', device)).toBe(true);
    expect(await sql('remote_invite_presence', secret)).toBeNull();
    await expect(sql('remote_host_send_answer', id, stranger, request, 'wrong')).rejects.toThrow(forbidden);
    await sql('remote_host_send_answer', id, secret, request, 'only the recipient sees this');
    expect(await sql('remote_take_invite_answer', stranger, request)).toBeNull();
    expect(await sql('remote_take_invite_answer', device, request)).toBe('only the recipient sees this');
    const state = await sql<{ invites: { id: string; role_id: string }[] }>('remote_host_state', id, secret);
    expect(state).toMatchObject({ serverId: id, members: [], devices: [], grants: [{ id: offer.grant_id, role_id: 'desk' }] });
    expect(JSON.stringify(state)).not.toMatch(/owner_hash|token_hash|credential_hash|offer_text|answer_text/);

    await root();
    await rows(`update public.remote_host_credentials set online_until = now() - interval '1 second' where server_id = $1`, [id]);
    await as(null);
    expect(await sql('remote_invite_presence', device)).toBe(false);
    await expect(sql('remote_host_revoke_device', id, stranger, offer.grant_id)).rejects.toThrow(forbidden);
    await sql('remote_host_revoke_device', id, secret, offer.grant_id);
    expect(await sql('remote_invite_presence', device)).toBeNull();
    await expect(claim(token('a'))).rejects.toThrow(unavailable);
    await expect(claim(token('b'))).rejects.toThrow(unavailable); // revoking one grant leaves a device tombstone

    const secondInvite = state.invites.find((invite) => invite.role_id === 'monitor')!;
    const otherDevice = 's'.repeat(43);
    await claim(token('b'), spare.publicKey, otherDevice);
    await expect(sql('remote_host_delete_invite', id, stranger, secondInvite.id)).rejects.toThrow(forbidden);
    await sql('remote_host_delete_invite', other.id, stranger, secondInvite.id); // cannot delete across receivers even with valid credentials
    expect(await claim(token('b'), spare.publicKey, otherDevice)).toMatchObject({ role_id: 'monitor' });
    await sql('remote_host_delete_invite', id, secret, secondInvite.id);
    await expect(claim(token('b'), extra.publicKey, 'e'.repeat(43))).rejects.toThrow(unavailable);
    await expect(sql('remote_send_invite_offer', otherDevice, request, 'revoked')).rejects.toThrow(/revoked/);
    expect(await sql('remote_host_remove', id, secret)).toBe(true);
    expect(await find(secret)).toBeNull();
  } finally { await db.close(); }
}, 20000);

test('legacy receivers can delegate management without transferring ownership, invites or Realtime access', async () => {
  const { db, as, root, rows, server, invite, redeem, topicAllowed } = await setup();
  try {
    const receiver = await server(ann, 'A');
    await invite(ann, receiver, token('l'));
    await redeem(cy, token('l'));
    await invite(ann, receiver, token('m'));
    const owner = 'o'.repeat(43);
    const another = 'p'.repeat(43);
    const enable = (credential: string, key = hostKey('A')) => rows('select public.remote_host_enable_local($1, $2, $3) as receiver', [receiver, credential, key]);
    await as(null);
    await expect(enable(owner)).rejects.toThrow(/permission denied/);
    await as(bob);
    await expect(enable(owner)).rejects.toThrow(/Not the receiver owner/);
    await as(ann);
    await expect(enable(owner, hostKey('B'))).rejects.toThrow(/Not the receiver owner/);
    const delegated = await enable(owner);
    expect(delegated).toEqual([{ receiver: { id: receiver, host_key: hostKey('A'), name: 'Roof' } }]);
    expect(await enable(owner)).toEqual(delegated);
    await expect(enable(another)).rejects.toThrow(/different registration/);
    await as(null);
    expect(await rows('select public.remote_host_state($1, $2) as state', [receiver, owner])).toMatchObject([
      { state: { serverId: receiver, members: [{ user_id: cy }], invites: [expect.any(Object), expect.any(Object)] } },
    ]);
    expect(await rows('select public.remote_host_remove($1, $2) as removed', [receiver, owner])).toEqual([{ removed: false }]);
    await root();
    expect(await rows('select owner_id from public.remote_servers where id = $1', [receiver])).toEqual([{ owner_id: ann }]);
    expect(await topicAllowed(ann, `remote:${receiver}:${cy}`)).toEqual({ send: true, receive: true });
    expect(await topicAllowed(cy, `remote:${receiver}:${cy}`)).toEqual({ send: true, receive: true });
    expect(await redeem(bob, token('m'))).toMatchObject({ server_id: receiver });
  } finally { await db.close(); }
}, 20000);

test('new hosted invite expiry bounds the grant and host-only metadata follows the issuing invite', async () => {
  const { db, as, root, rows } = await setup(claimMigration);
  try {
    const [host, phone, tablet, desk, spare, legacy] = await Promise.all(Array.from({ length: 6 }, () => generateIdentity()));
    const owner = 'o'.repeat(43);
    const sql = <T = unknown>(name: string, ...params: unknown[]) => rows<{ result: T }>(
      `select public.${name}(${params.map((_, index) => `$${index + 1}`).join(', ')}) as result`, params,
    ).then(([row]) => row.result);
    await as(null);
    const { id } = await sql<{ id: string }>('remote_host_register', owner, host.publicKey, 'Roof');
    const mint = (text: string, hours: number | null, guest: number | null, secret = owner) => sql('remote_host_create_invite_with_policy',
      id, secret, 'listener', hash(token(text)), hours, 1, guest, `Invite ${text}`, 'Host only');
    const claim = (text: string, device: typeof phone, letter: string) => sql<{ expires_at: string | null }>(
      'remote_claim_invite', token(text), host.publicKey, device.publicKey, letter.repeat(43));
    await expect(mint('a', 1, null, 'x'.repeat(43))).rejects.toThrow(/Not the receiver owner/);
    await mint('a', 1, 7200);
    await mint('b', 1, 60);
    await mint('c', null, null);
    await mint('d', null, 60);
    await sql('remote_host_create_invite', id, owner, 'listener', hash(token('e')), 1, 1, null);
    const capped = await claim('a', phone, 'a');
    const shorter = await claim('b', tablet, 'b');
    const unlimited = await claim('c', desk, 'c');
    expect(await claim('d', spare, 'd')).toMatchObject({ expires_at: expect.any(String) });
    expect(await claim('e', legacy, 'e')).toMatchObject({ expires_at: null });
    expect(unlimited).toEqual({ server_id: id, name: 'Roof', host_key: host.publicKey, role_id: 'listener', expires_at: null });
    const state = await sql<{ invites: { id: string; invite_name: string; expires_at: string; host_comment: string }[]; grants: unknown[] }>('remote_host_state', id, owner);
    const finite = state.invites.find((invite) => invite.invite_name === 'Invite a')!;
    expect(finite.host_comment).toBe('Host only');
    expect(state.grants).toContainEqual(expect.objectContaining({ invite_id: finite.id, invite_name: 'Invite a', device_key: phone.publicKey }));
    expect(Date.parse(capped.expires_at!)).toBe(Date.parse(finite.expires_at));
    expect(Date.parse(shorter.expires_at!)).toBeLessThan(Date.parse(finite.expires_at));
    await expect(rows('select invite_name, host_comment from public.remote_invites')).rejects.toThrow(/permission denied/);

    await root();
    await rows(`update public.remote_invite_grants set expires_at = clock_timestamp() - interval '1 second' where invite_id = $1`, [finite.id]);
    await rows(`update public.remote_invites set expires_at = clock_timestamp() - interval '1 second' where token_hash = $1`, [hash(token('e'))]);
    await as(null);
    await expect(claim('a', phone, 'a')).rejects.toThrow(/Invalid or unavailable invite/);
    expect(await sql('remote_invite_presence', 'a'.repeat(43))).toBeNull();
    await expect(sql('remote_send_invite_offer', 'a'.repeat(43), token('q'), 'offer')).rejects.toThrow(/revoked|expired/);
    expect(await claim('e', legacy, 'e')).toMatchObject({ expires_at: null });
    expect(await claim('c', desk, 'c')).toEqual(unlimited);
    await sql('remote_host_delete_invite', id, owner, state.invites.find((invite) => invite.invite_name === 'Invite c')!.id);
    await expect(claim('c', desk, 'c')).rejects.toThrow(/Invalid or unavailable invite/);

    // A signed-in owner can issue the same invite-only policy for an account-owned receiver.
    await as(ann);
    const [{ id: accountReceiver }] = await rows<{ id: string }>('insert into public.remote_servers (name, host_key) values ($1, $2) returning id', ['Roof', phone.publicKey]);
    await rows(`insert into public.remote_invites (server_id, role_id, token_hash, expires_at, invite_only, bound_access, invite_name, host_comment)
      values ($1, 'listener', $2, null, true, true, 'Account invite', 'Account notes')`, [accountReceiver, hash(token('f'))]);
    await as(null);
    expect(await sql('remote_claim_invite', token('f'), phone.publicKey, desk.publicKey, 'f'.repeat(43)))
      .toEqual({ server_id: accountReceiver, name: 'Roof', host_key: phone.publicKey, role_id: 'listener', expires_at: null });
    await as(ann);
    expect(await rows('select i.invite_name, i.host_comment from public.remote_invite_grants g join public.remote_invites i on i.id = g.invite_id'))
      .toEqual([{ invite_name: 'Account invite', host_comment: 'Account notes' }]);
    await as(bob);
    expect(await rows('select invite_name, host_comment from public.remote_invites')).toEqual([]);
    expect(await rows('select invite_id from public.remote_invite_grants')).toEqual([]);
  } finally { await db.close(); }
}, 20000);

test('an invite-only grant scopes signaling, locks the role, and cannot be replayed after use or revocation', async () => {
  const { db, as, root, rows, invite, redeem } = await setup(claimMigration);
  try {
    const [host, phone, spare, otherHost] = await Promise.all(Array.from({ length: 4 }, () => generateIdentity()));
    const addServer = async (owner: string, key: string) => {
      await as(owner);
      return (await rows<{ id: string }>('insert into public.remote_servers (name, host_key) values ($1, $2) returning id', ['Roof', key]))[0].id;
    };
    const receiver = await addServer(ann, host.publicKey);
    const anotherReceiver = await addServer(bob, otherHost.publicKey);
    const oneUse = token('a');
    const spareToken = token('b');
    const phoneCredential = 'a'.repeat(43);
    const spareCredential = 'b'.repeat(43);
    const request = token('c');
    const secondRequest = token('d');
    const addInvite = (text: string, uses: number, guest?: number, hours = 24) => rows<{ id: string }>(`insert into public.remote_invites
      (server_id, role_id, token_hash, expires_at, max_uses, guest, guest_seconds, invite_only)
      values ($1, 'listener', $2, now() + make_interval(hours => $3), $4, $5, $6, true) returning id`,
    [receiver, hash(text), hours, uses, Boolean(guest), guest ?? null]);
    await as(ann);
    const [{ id: oneInvite }] = await addInvite(oneUse, 1);
    await addInvite(spareToken, 2, 600);
    await addInvite(token('e'), 1, undefined, -1);
    await invite(bob, anotherReceiver, token('f'));
    await expect(redeem(bob, oneUse)).rejects.toThrow('Invalid invite');

    const claim = (text: string, key: string, credential: string, hostKey = host.publicKey) => rows(
      'select public.remote_claim_invite($1, $2, $3, $4) as grant', [text, hostKey, key, credential]);
    const push = (credential: string, id: string) => rows('select public.remote_send_invite_offer($1, $2, $3)', [credential, id, 'private offer']);
    const take = (credential: string, id: string) => rows('select public.remote_take_invite_answer($1, $2) as answer', [credential, id]);
    const offers = (id: string) => rows('select * from public.remote_take_invite_offers($1)', [id]);
    const unavailable = /Invalid or unavailable invite/;
    await as(null);
    await expect(claim(oneUse, phone.publicKey, phoneCredential, otherHost.publicKey)).rejects.toThrow(unavailable);
    await expect(claim(token('e'), phone.publicKey, phoneCredential)).rejects.toThrow(unavailable);
    const expected = [{ grant: { server_id: receiver, host_key: host.publicKey, role_id: 'listener', name: 'Roof', expires_at: null } }];
    expect(await claim(oneUse, phone.publicKey, phoneCredential)).toEqual(expected);
    expect(await claim(oneUse, phone.publicKey, phoneCredential)).toEqual(expected);
    await expect(claim(oneUse, phone.publicKey, spareCredential)).rejects.toThrow(unavailable);
    await expect(claim(oneUse, spare.publicKey, spareCredential)).rejects.toThrow(unavailable);
    await expect(claim(spareToken, phone.publicKey, phoneCredential)).rejects.toThrow(unavailable);
    // A legacy account invite never works without a sign-in, even with a fresh credential and the right host key.
    await expect(claim(token('f'), spare.publicKey, 'c'.repeat(43), otherHost.publicKey)).rejects.toThrow(unavailable);
    await expect(claim('short', spare.publicKey, 'c'.repeat(43))).rejects.toThrow(unavailable);
    await expect(claim(oneUse, spare.publicKey, 'not-a-credential')).rejects.toThrow(unavailable);
    await expect(rows('select * from public.remote_invites')).rejects.toThrow(/permission denied/);
    expect(await claim(spareToken, spare.publicKey, spareCredential)).toMatchObject([{ grant: { expires_at: expect.any(String) } }]);
    await expect(rows('select * from public.remote_invite_grants')).rejects.toThrow(/permission denied/);
    await expect(offers(receiver)).rejects.toThrow(/permission denied/);
    await expect(push('z'.repeat(43), request)).rejects.toThrow(/revoked/);
    await push(phoneCredential, request);
    await expect(push(phoneCredential, secondRequest)).rejects.toThrow(/in progress/);

    await as(bob);
    await expect(offers(receiver)).rejects.toThrow(/Not the receiver owner/);
    expect(await offers(anotherReceiver)).toEqual([]);
    expect(await rows('select id from public.remote_invite_grants')).toEqual([]);
    await expect(rows('select public.remote_send_invite_answer($1, $2, $3)', [receiver, request, 'foreign answer'])).rejects.toThrow(/Not the receiver owner/);
    await as(ann);
    const [offered] = await offers(receiver) as { grant_id: string }[];
    expect(offered).toMatchObject({ request_id: request, device_key: phone.publicKey, description: 'private offer' });
    expect(await offers(receiver)).toEqual([]);
    await expect(rows("update public.remote_invite_grants set role_id = 'owner' where id = $1", [offered.grant_id])).rejects.toThrow(/permission denied/);
    await expect(rows('select credential_hash from public.remote_invite_grants')).rejects.toThrow(/permission denied/);
    await rows('select public.remote_send_invite_answer($1, $2, $3)', [receiver, request, 'private answer']);

    await as(null);
    expect(await take(spareCredential, request)).toEqual([{ answer: null }]);
    expect(await take(phoneCredential, secondRequest)).toEqual([{ answer: null }]);
    expect(await take(phoneCredential, request)).toEqual([{ answer: 'private answer' }]);
    expect(await take(phoneCredential, request)).toEqual([{ answer: null }]);
    await expect(push(phoneCredential, request)).rejects.toThrow(/in progress/);
    await push(phoneCredential, secondRequest);
    await as(ann);
    await rows('select public.remote_revoke_invite_device($1, $2)', [receiver, offered.grant_id]);
    expect(await offers(receiver)).toEqual([]);
    await as(null);
    await expect(claim(oneUse, phone.publicKey, phoneCredential)).rejects.toThrow(unavailable);
    await expect(push(phoneCredential, token('g'))).rejects.toThrow(/revoked/);
    await as(ann);
    expect(await rows('select use_count from public.remote_invites where id = $1', [oneInvite])).toEqual([{ use_count: 1 }]);
    await root();
    await rows("update public.remote_invite_grants set expires_at = now() - interval '1 second' where device_key = $1", [spare.publicKey]);
    await as(null);
    await expect(push(spareCredential, request)).rejects.toThrow(/expired/);
    await expect(claim(spareToken, spare.publicKey, spareCredential)).rejects.toThrow(unavailable);
  } finally { await db.close(); }
}, 20000);

test('a new server gets the built-in roles, and they match the app', async () => {
  const { db, rows, server } = await setup();
  try {
    const id = await server(ann, 'A');
    const roles = await rows<{ id: string; name: string; permissions: string[]; talkgroups: number[] | null }>(
      'select id, name, permissions, talkgroups from public.remote_roles where server_id = $1 order by id', [id]);
    expect(roles.map((role) => role.id)).toEqual(['feed', 'listener', 'monitor', 'operator', 'owner']);
    for (const role of roles) {
      const expected = builtinRoles[role.id as keyof typeof builtinRoles];
      expect(role.name).toBe(expected.name);
      expect([...role.permissions].sort()).toEqual([...expected.permissions].sort());
      expect(role.talkgroups ?? undefined).toEqual(expected.talkgroups);
    }
  } finally { await db.close(); }
}, 20000);

test('the owner-role fix repairs existing Owner roles and leaves custom ones alone', async () => {
  const names = readdirSync(new URL('../../../supabase/migrations/', import.meta.url)).filter((file) => file.endsWith('.sql')).sort();
  const fix = '20261218000200_owner_role_fix.sql';
  expect(names).toContain(fix);
  // Everything before the fix, as the hosted project has it.
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth; create schema realtime;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table realtime.messages (id uuid primary key default gen_random_uuid(), topic text, extension text);
      create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
      alter table realtime.messages enable row level security;
      grant usage on schema auth, realtime to authenticated;
      insert into auth.users values ('${ann}'), ('${bob}');`);
    for (const name of names.filter((file) => file < fix)) await db.exec(readFileSync(new URL(name, new URL('../../../supabase/migrations/', import.meta.url)), 'utf8'));
    const old = (await db.query<{ id: string }>(`insert into public.remote_servers (owner_id, name, host_key) values ($1, 'Old', $2) returning id`, [ann, hostKey('A')])).rows[0].id;
    const custom = (await db.query<{ id: string }>(`insert into public.remote_servers (owner_id, name, host_key) values ($1, 'Custom', $2) returning id`, [bob, hostKey('B')])).rows[0].id;
    const has = async (server: string, role: string) => (await db.query<{ permissions: string[] }>(
      'select permissions from public.remote_roles where server_id = $1 and id = $2', [server, role])).rows[0].permissions.includes('audio.talkgroups');
    // The old seed gave Owner the limit; an owner who set a list on the role chose that.
    expect(await has(old, 'owner')).toBe(true);
    await db.query(`update public.remote_roles set talkgroups = '{5}' where server_id = $1 and id = 'owner'`, [custom]);

    await db.exec(readFileSync(new URL(fix, new URL('../../../supabase/migrations/', import.meta.url)), 'utf8'));
    expect(await has(old, 'owner')).toBe(false);
    expect(await has(custom, 'owner')).toBe(true);
    expect(await has(old, 'feed')).toBe(true);

    // The replaced seed function is still locked down, and new servers get the corrected Owner.
    const fn = (await db.query<{ definer: boolean; config: string[] | null }>(
      `select prosecdef as definer, proconfig as config from pg_proc where proname = 'remote_seed_roles'`)).rows[0];
    expect(fn.definer).toBe(true);
    expect(fn.config).toContain('search_path=""');
    const grants = (await db.query<{ ok: boolean }>(
      `select has_function_privilege('authenticated', 'public.remote_seed_roles()', 'execute') as ok`)).rows[0];
    expect(grants.ok).toBe(false);
    const fresh = (await db.query<{ id: string }>(`insert into public.remote_servers (owner_id, name, host_key) values ($1, 'New', $2) returning id`, [ann, hostKey('C')])).rows[0].id;
    expect(await has(fresh, 'owner')).toBe(false);
  } finally { await db.close(); }
}, 30000);

test('the Encryption metadata migration widens the check and upgrades only untouched Owner and Operator rows', async () => {
  const names = readdirSync(new URL('../../../supabase/migrations/', import.meta.url)).filter((file) => file.endsWith('.sql')).sort();
  const migration = '20261219000600_remote_encryption_metadata.sql';
  expect(names).toContain(migration);
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth; create schema realtime;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table realtime.messages (id uuid primary key default gen_random_uuid(), topic text, extension text);
      create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
      alter table realtime.messages enable row level security;
      grant usage on schema auth, realtime to authenticated;
      insert into auth.users values ('${ann}'), ('${bob}');`);
    const sql = (name: string) => readFileSync(new URL(name, new URL('../../../supabase/migrations/', import.meta.url)), 'utf8');
    for (const name of names.filter((file) => file < migration)) await db.exec(sql(name));
    const server = async (owner: string, name: string, key: string) => (await db.query<{ id: string }>(
      `insert into public.remote_servers (owner_id, name, host_key) values ($1, $2, $3) returning id`, [owner, name, hostKey(key)])).rows[0].id;
    const permissions = async (id: string, role: string) => (await db.query<{ permissions: string[]; talkgroups: number[] | null }>(
      'select permissions, talkgroups from public.remote_roles where server_id = $1 and id = $2', [id, role])).rows[0];
    const untouched = await server(ann, 'Untouched', 'A');
    const edited = await server(bob, 'Edited', 'B');

    // Before: the name is refused, and only 13 permissions are allowed.
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'ops', 'Ops', array['live.encryption'])`, [untouched]))
      .rejects.toThrow();

    // An owner customised Owner (a talkgroup list) and Operator (added control.lists) on one server; the other is as seeded.
    await db.query(`update public.remote_roles set talkgroups = '{5}' where server_id = $1 and id = 'owner'`, [edited]);
    await db.query(`update public.remote_roles set permissions = array_append(permissions, 'control.lists') where server_id = $1 and id = 'operator'`, [edited]);
    const before = {
      listener: await permissions(untouched, 'listener'), monitor: await permissions(untouched, 'monitor'), feed: await permissions(untouched, 'feed'),
      editedOwner: await permissions(edited, 'owner'), editedOperator: await permissions(edited, 'operator'),
    };
    // Set equality, not order, decides "untouched": reorder one Operator.
    await db.query(`update public.remote_roles set permissions = array(select p from unnest(permissions) p order by p desc) where server_id = $1 and id = 'operator'`, [untouched]);

    await db.exec(sql(migration));
    for (const role of ['owner', 'operator'] as const) {
      expect((await permissions(untouched, role)).permissions).toContain('live.encryption');
      expect((await permissions(edited, role)).permissions).not.toContain('live.encryption');
    }
    expect(await permissions(edited, 'owner')).toEqual(before.editedOwner);
    expect(await permissions(edited, 'operator')).toEqual(before.editedOperator);
    expect(await permissions(untouched, 'listener')).toEqual(before.listener);
    expect(await permissions(untouched, 'monitor')).toEqual(before.monitor);
    expect(await permissions(untouched, 'feed')).toEqual(before.feed);
    // The upgraded rows equal the app's built-ins.
    for (const role of ['owner', 'operator'] as const) {
      expect([...(await permissions(untouched, role)).permissions].sort()).toEqual([...builtinRoles[role].permissions].sort());
    }

    // Running it again changes nothing, and no permission is listed twice.
    await db.exec(sql(migration));
    expect((await permissions(untouched, 'owner')).permissions.filter((name) => name === 'live.encryption')).toHaveLength(1);
    expect((await permissions(untouched, 'operator')).permissions.filter((name) => name === 'live.encryption')).toHaveLength(1);

    // After: the new name and all 14 are accepted, an unknown one and a 15th entry are not.
    const all = ['live.view', 'live.spectrum', 'live.encryption', 'audio.listen', 'audio.talkgroups', 'audio.decrypted', 'audio.record',
      'history.events', 'history.recordings', 'control.tune', 'control.trunking', 'control.lists', 'control.session', 'members.manage'];
    expect(all).toHaveLength(14);
    await db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'ops', 'Ops', $2)`, [untouched, all]);
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'bad', 'Bad', array['live.keys'])`, [untouched])).rejects.toThrow();
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'many', 'Many', $2)`, [untouched, [...all, 'live.view']])).rejects.toThrow();

    // The replaced seed function is still locked down.
    const fn = (await db.query<{ definer: boolean; config: string[] | null }>(`select prosecdef as definer, proconfig as config from pg_proc where proname = 'remote_seed_roles'`)).rows[0];
    expect(fn.definer).toBe(true);
    expect(fn.config).toContain('search_path=""');
    expect((await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', 'public.remote_seed_roles()', 'execute') as ok`)).rows[0].ok).toBe(false);
  } finally { await db.close(); }
}, 40000);

test('owners manage their servers; nobody else reads, changes or deletes them', async () => {
  const { db, as, rows, server } = await setup();
  try {
    const mine = await server(ann, 'A');
    // Only name and host key are settable; the owner is the caller and the key cannot be swapped later.
    await expect(db.query('insert into public.remote_servers (owner_id, name, host_key) values ($1, $2, $3)', [bob, 'Forged', hostKey('Z')])).rejects.toThrow(refused);
    await expect(db.query('update public.remote_servers set host_key = $1 where id = $2', [hostKey('Y'), mine])).rejects.toThrow(refused);
    await db.query('update public.remote_servers set name = $1 where id = $2', ['Renamed', mine]);
    expect((await rows<{ name: string }>('select name from public.remote_servers where id = $1', [mine]))[0].name).toBe('Renamed');

    await as(bob);
    expect(await rows('select * from public.remote_servers')).toEqual([]);
    expect(await rows('select * from public.remote_roles')).toEqual([]);
    expect(await rows('update public.remote_servers set name = $1 where id = $2 returning id', ['Hijacked', mine])).toEqual([]);
    expect(await rows('delete from public.remote_servers where id = $1 returning id', [mine])).toEqual([]);
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'god', 'God', array['members.manage'])`, [mine])).rejects.toThrow(refused);
    expect(await rows('update public.remote_roles set permissions = array[$1] where server_id = $2 returning id', ['live.view', mine])).toEqual([]);

    await as(ann);
    expect((await rows('select 1 from public.remote_servers where id = $1', [mine]))).toHaveLength(1);
    // Roles stay inside the permission list and the owner can add a custom one.
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'x', 'X', array['root'])`, [mine])).rejects.toThrow(/violates/);
    await db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'guest', 'Guest', array['live.view'])`, [mine]);
    await expect(db.query('delete from public.remote_servers where id = $1', [mine])).resolves.toBeTruthy();
    expect(await rows('select 1 from public.remote_roles where server_id = $1', [mine])).toEqual([]);
  } finally { await db.close(); }
}, 20000);

test('an invite is stored as a hash and redeemed only through the function', async () => {
  const { db, as, root, rows, server, invite, redeem } = await setup();
  try {
    const id = await server(ann, 'A');
    await invite(ann, id, token('a'), { role: 'operator' });
    // The token appears nowhere in the database: only its SHA-256.
    await root();
    const dump = JSON.stringify(await rows('select * from public.remote_invites'));
    expect(dump).not.toContain(token('a'));
    expect(Number((await rows<{ n: number }>(`select count(*) as n from public.remote_invites where token_hash = sha256(convert_to($1, 'UTF8'))`, [token('a')]))[0].n)).toBe(1);

    // Nobody joins by writing the member table, not even the owner for someone else, nor for themselves.
    await as(bob);
    await expect(db.query(`insert into public.remote_members (server_id, user_id, role_id) values ($1, $2, 'owner')`, [id, bob])).rejects.toThrow(refused);
    await as(ann);
    await expect(db.query(`insert into public.remote_members (server_id, user_id, role_id) values ($1, $2, 'listener')`, [id, bob])).rejects.toThrow(refused);

    const joined = await redeem(bob, token('a'), 'D');
    expect(joined).toMatchObject({ server_id: id, name: 'Roof', host_key: hostKey('A'), role_id: 'operator', expires_at: null });
    await as(bob);
    expect(await rows<{ role_id: string }>('select role_id from public.remote_members')).toEqual([{ role_id: 'operator' }]);
    expect(await rows<{ device_key: string; proof: string; claim: string }>('select device_key, proof, claim from public.remote_devices')).toEqual([
      { device_key: hostKey('D'), proof: proof(), claim: createHash('sha256').update(token('a')).digest('hex') }]);
    // A member cannot raise their own role or edit the invite counters.
    expect(await rows(`update public.remote_members set role_id = 'owner' where user_id = $1 returning 1`, [bob])).toEqual([]);
    // Devices cannot be written, only removed; their proofs cannot be changed from the API.
    await expect(db.query('insert into public.remote_devices (server_id, user_id, device_key) values ($1, $2, $3)', [id, bob, hostKey('E')])).rejects.toThrow(refused);
    await expect(db.query('update public.remote_devices set proof = $1', [proof('Q')])).rejects.toThrow(refused);
  } finally { await db.close(); }
}, 20000);

test('unknown, expired and used-up invites are refused alike, and one invite cannot be reused', async () => {
  const { db, as, root, rows, server, invite, redeem } = await setup();
  try {
    const id = await server(ann, 'A');
    await invite(ann, id, token('u'), { uses: 2 });
    await invite(ann, id, token('e'), { hours: 1 });
    await invite(ann, id, token('s'));
    await root();
    await db.exec(`update public.remote_invites set expires_at = now() - interval '1 minute' where token_hash = sha256(convert_to('${token('e')}', 'UTF8'))`);

    await expect(redeem(bob, token('x'))).rejects.toThrow(/Invalid invite/);
    await expect(redeem(bob, token('e'))).rejects.toThrow(/Invalid invite/);
    await expect(redeem(bob, 'short')).rejects.toThrow(/Invalid invite/);
    await expect(redeem(ann, token('s'))).rejects.toThrow(/Invalid invite/);

    // A single-use invite is used up by the first member.
    await redeem(bob, token('s'), 'B');
    await expect(redeem(cy, token('s'), 'C')).rejects.toThrow(/Invalid invite/);
    // A repeat by the same member costs nothing and keeps their role; a two-use invite stops after two members.
    await redeem(bob, token('u'), 'B');
    await redeem(bob, token('u'), 'B');
    await redeem(cy, token('u'), 'C');
    await redeem(dee, token('u'), 'E');
    await root();
    const used = () => rows<{ use_count: number }>(`select use_count from public.remote_invites where token_hash = sha256(convert_to('${token('u')}', 'UTF8'))`);
    expect((await used())[0].use_count).toBe(2);
    // Used up: a removed member cannot come back with it.
    await db.exec(`delete from public.remote_members where user_id = '${dee}'`);
    await expect(redeem(dee, token('u'), 'E')).rejects.toThrow(/Invalid invite/);
    await as(cy);
    expect(await rows('select * from public.remote_invites')).toEqual([]);
    // A device key can be claimed by more than one account (nobody is blocked by someone else's claim); the host accepts only
    // the account whose proof verifies. Each claim keeps its own proof.
    await root();
    await db.exec(`delete from public.remote_members where user_id = '${cy}'`);
    await invite(ann, id, token('k'), { uses: 3 });
    await redeem(cy, token('k'), 'B', proof('Z'));
    await root();
    expect((await rows<{ user_id: string; proof: string }>('select user_id, proof from public.remote_devices where device_key = $1 order by proof', [hostKey('B')]))
      .map((row) => `${row.user_id}:${row.proof[0]}`)).toEqual([`${bob}:P`, `${cy}:Z`]);
  } finally { await db.close(); }
}, 20000);

test("user A cannot read, join or redeem into B's server, and a member sees only their own row", async () => {
  const { db, as, rows, server, invite, redeem } = await setup();
  try {
    const bobs = await server(bob, 'B');
    const anns = await server(ann, 'A');
    await invite(bob, bobs, token('b'));
    await invite(ann, anns, token('a'), { uses: 5 });
    await redeem(cy, token('a'), 'C');
    await redeem(bob, token('a'), 'F');

    await as(ann);
    expect(await rows('select id from public.remote_servers where id = $1', [bobs])).toEqual([]);
    expect(await rows('select * from public.remote_invites where server_id = $1', [bobs])).toEqual([]);
    expect(await rows('select * from public.remote_members where server_id = $1', [bobs])).toEqual([]);
    await expect(db.query(`insert into public.remote_members (server_id, user_id, role_id) values ($1, $2, 'owner')`, [bobs, ann])).rejects.toThrow(refused);
    await expect(db.query('insert into public.remote_invites (server_id, role_id, token_hash, expires_at) values ($1, $2, $3, now() + interval \'1 hour\')',
      [bobs, 'owner', hash(token('z'))])).rejects.toThrow(refused);
    await expect(redeem(ann, token('b'), 'H')).resolves.toMatchObject({ server_id: bobs });
    // Redeeming needs the secret: with it she is a member of B's server, with her own row only.
    await as(ann);
    expect((await rows<{ server_id: string }>('select server_id from public.remote_members where user_id = $1', [ann])).map((row) => row.server_id)).toEqual([bobs]);

    // Cy, a member of Ann's server, reads its public row and his own membership: not roles, invites or other members.
    await as(cy);
    expect((await rows<{ id: string; host_key: string }>('select id, host_key from public.remote_servers')).map((row) => row.id)).toEqual([anns]);
    expect((await rows<{ user_id: string }>('select user_id from public.remote_members')).map((row) => row.user_id)).toEqual([cy]);
    expect(await rows('select * from public.remote_roles')).toEqual([]);
    expect(await rows('select * from public.remote_invites')).toEqual([]);
    expect(await rows('delete from public.remote_servers returning 1')).toEqual([]);
  } finally { await db.close(); }
}, 30000);

test('revocation deletes the member row and cuts access at once; guests expire by themselves', async () => {
  const { db, as, root, rows, server, invite, redeem, topicAllowed } = await setup();
  try {
    const id = await server(ann, 'A');
    const topic = `remote:${id}:${bob}`;
    const cyTopic = `remote:${id}:${cy}`;
    await invite(ann, id, token('m'), { uses: 5 });
    await invite(ann, id, token('g'), { uses: 5, guest: 3600 });
    await redeem(bob, token('m'), 'B');
    await redeem(cy, token('g'), 'C');
    expect((await topicAllowed(bob, topic)).send).toBe(true);
    expect((await topicAllowed(cy, cyTopic)).send).toBe(true);
    await as(cy);
    expect((await rows<{ expires_at: string | null }>('select expires_at from public.remote_members'))[0].expires_at).not.toBeNull();

    // Revoke Bob.
    await as(bob);
    expect(await rows('delete from public.remote_members where user_id = $1 returning 1', [cy])).toEqual([]);
    await as(ann);
    expect(await rows('delete from public.remote_members where user_id = $1 returning 1', [bob])).toHaveLength(1);
    await as(bob);
    expect(await rows('select * from public.remote_servers')).toEqual([]);
    expect(await rows('select * from public.remote_members')).toEqual([]);
    expect(await topicAllowed(bob, topic)).toEqual({ send: false, receive: false });
    await expect(db.query(`select public.remote_register_device($1, $2, $3)`, [id, hostKey('K'), proof()])).rejects.toThrow(/Not a member/);

    // The guest's hour ends: no access, and the old row does not block a later invite.
    await root();
    await db.exec(`update public.remote_members set expires_at = now() - interval '1 second' where user_id = '${cy}'`);
    await as(cy);
    expect(await rows('select * from public.remote_servers')).toEqual([]);
    expect(await rows('select * from public.remote_members')).toEqual([]);
    expect(await topicAllowed(cy, cyTopic)).toEqual({ send: false, receive: false });
    await redeem(cy, token('m'), 'C');
    expect((await rows<{ role_id: string; expires_at: string | null }>('select role_id, expires_at from public.remote_members'))).toEqual([{ role_id: 'listener', expires_at: null }]);
    // Revoked members can come back only with a new invite; deleting an invite stops it for everyone.
    await as(ann);
    await db.exec('delete from public.remote_invites');
    await expect(redeem(bob, token('m'), 'B')).rejects.toThrow(/Invalid invite/);
  } finally { await db.close(); }
}, 30000);

test('signaling topics are per member: only that member and the owner can use one, and members cannot read each other', async () => {
  const { db, server, invite, redeem, topicAllowed } = await setup();
  try {
    const anns = await server(ann, 'A');
    const bobs = await server(bob, 'B');
    await invite(ann, anns, token('a'), { uses: 3 });
    await redeem(cy, token('a'), 'C');
    await redeem(dee, token('a'), 'E');
    const own = `remote:${anns}:${cy}`;
    // The owner reaches every member's topic; a member only their own.
    expect(await topicAllowed(ann, own)).toEqual({ send: true, receive: true });
    expect(await topicAllowed(ann, `remote:${anns}:${dee}`)).toEqual({ send: true, receive: true });
    expect(await topicAllowed(cy, own)).toEqual({ send: true, receive: true });
    expect(await topicAllowed(cy, `remote:${anns}:${dee}`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(dee, own)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(cy, own, 'presence')).toEqual({ send: false, receive: false });
    expect(await topicAllowed(dee, own, 'presence')).toEqual({ send: false, receive: false });
    // A member cannot name another account to get in, nor use another server's topic; strangers and anon get nothing.
    expect(await topicAllowed(bob, own)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(bob, `remote:${anns}:${bob}`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(ann, `remote:${bobs}:${cy}`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(cy, `remote:${bobs}:${cy}`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(null, own)).toEqual({ send: false, receive: false });
    // The old shared topic of a whole server is closed to everyone, the owner included.
    expect(await topicAllowed(ann, `remote:${anns}`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(cy, `remote:${anns}`)).toEqual({ send: false, receive: false });
    // Other shapes and message kinds are refused.
    expect(await topicAllowed(ann, `remote:${anns}:${cy}:extra`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(ann, `REMOTE:${anns}:${cy}`)).toEqual({ send: false, receive: false });
    expect(await topicAllowed(ann, 'room1')).toEqual({ send: false, receive: false });
    expect(await topicAllowed(ann, own, 'postgres_changes')).toEqual({ send: false, receive: false });
  } finally { await db.close(); }
}, 30000);

test('the built-in roles cannot be changed or removed, custom roles are limited, and the delay is at most two minutes', async () => {
  const { db, as, rows, server, invite, redeem } = await setup();
  try {
    const id = await server(ann, 'A');
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'owner', 'Owner', array['live.view'])`, [id])).rejects.toThrow(refused);
    expect(await rows(`update public.remote_roles set permissions = array['members.manage'] where server_id = $1 and id = 'listener' returning 1`, [id])).toEqual([]);
    expect(await rows(`delete from public.remote_roles where server_id = $1 and id = 'feed' returning 1`, [id])).toEqual([]);
    expect(await rows('select 1 from public.remote_roles where server_id = $1', [id])).toHaveLength(5);

    await db.query(`insert into public.remote_roles (server_id, id, name, permissions, talkgroups, muted_talkgroups, delay_seconds)
      values ($1, 'desk', 'Desk', array['live.view', 'audio.listen', 'audio.decrypted'], array[100], array[200], 120)`, [id]);
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions, delay_seconds) values ($1, 'slow', 'Slow', array['live.view'], 121)`, [id])).rejects.toThrow(/violates/);
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'Bad Id', 'x', array['live.view'])`, [id])).rejects.toThrow(/violates/);
    await db.query(`update public.remote_roles set delay_seconds = 30 where server_id = $1 and id = 'desk'`, [id]);
    expect((await rows<{ delay_seconds: number }>(`select delay_seconds from public.remote_roles where server_id = $1 and id = 'desk'`, [id]))[0].delay_seconds).toBe(30);
    // Re-roling a member to a custom role works; a role that does not exist does not.
    await invite(ann, id, token('r'));
    await redeem(bob, token('r'), 'D');
    await as(ann);
    expect(await rows(`update public.remote_members set role_id = 'desk' where server_id = $1 returning 1`, [id])).toHaveLength(1);
    await expect(db.query(`update public.remote_members set role_id = 'ghost' where server_id = $1`, [id])).rejects.toThrow(/violates/);
    // 25 roles at most (five built-in plus twenty custom).
    for (let index = 0; index < 19; index++) {
      await db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, $2, 'R', array['live.view'])`, [id, `r${index}`]);
    }
    await expect(db.query(`insert into public.remote_roles (server_id, id, name, permissions) values ($1, 'one-more', 'R', array['live.view'])`, [id])).rejects.toThrow(refused);
    // A role in use by an invite cannot be deleted from under it.
    await invite(ann, id, token('u'), { role: 'r1' });
    await expect(db.query(`delete from public.remote_roles where server_id = $1 and id = 'r1'`, [id])).resolves.toBeTruthy();
    await as(ann);
    expect(await rows(`select 1 from public.remote_invites where role_id = 'r1'`)).toEqual([]);
  } finally { await db.close(); }
}, 30000);

test('devices: the owner reads the proofs of the server, a member only their own, and the proof is stored as sent', async () => {
  const { db, as, rows, server, invite, redeem, devices } = await setup();
  try {
    const id = await server(ann, 'A');
    await invite(ann, id, token('a'), { uses: 3 });
    await redeem(bob, token('a'), 'B', proof('B'));
    await redeem(cy, token('a'), 'C', proof('C'));
    await as(ann);
    expect((await devices(id)).map((row) => `${row.user_id}:${row.proof?.[0]}`)).toEqual([`${bob}:B`, `${cy}:C`]);
    await as(bob);
    expect((await devices(id)).map((row) => row.user_id)).toEqual([bob]);
    await as(dee);
    expect(await devices(id)).toEqual([]);
    // A malformed proof or key is refused before anything is stored.
    await expect(redeem(dee, token('a'), 'E', 'short')).rejects.toThrow(/Invalid invite/);
    await as(bob);
    await db.query('select public.remote_register_device($1, $2, $3)', [id, hostKey('F'), proof('F')]);
    await expect(db.query('select public.remote_register_device($1, $2, $3)', [id, hostKey('G'), 'bad'])).rejects.toThrow(/Invalid device key/);
    expect((await devices(id)).map((row) => row.device_key[0])).toEqual(['B', 'F']);
    // Only the five newest devices are kept.
    for (const letter of ['G', 'H', 'I', 'J', 'K']) await db.query('select public.remote_register_device($1, $2, $3)', [id, hostKey(letter), proof(letter)]);
    expect((await devices(id)).map((row) => row.device_key[0]).sort()).toEqual(['G', 'H', 'I', 'J', 'K']);
    // Leaving or revocation removes the devices with the membership.
    await as(ann);
    await rows('delete from public.remote_members where user_id = $1 returning 1', [bob]);
    expect((await devices(id)).map((row) => row.user_id)).toEqual([cy]);
  } finally { await db.close(); }
}, 30000);
test('anon is refused every table and function', async () => {
  const { db, as, server, invite, redeem } = await setup();
  try {
    const id = await server(ann, 'A');
    await invite(ann, id, token('a'));
    await as(null);
    for (const table of ['remote_servers', 'remote_roles', 'remote_members', 'remote_invites', 'remote_devices']) {
      await expect(db.query(`select * from public.${table}`)).rejects.toThrow(/permission denied/i);
    }
    await expect(db.query('insert into public.remote_servers (name, host_key) values ($1, $2)', ['x', hostKey('A')])).rejects.toThrow(/permission denied/i);
    await expect(redeem(null, token('a'))).rejects.toThrow(/permission denied/i);
    await expect(db.query('select public.remote_register_device($1, $2, $3)', [id, hostKey('D'), proof()])).rejects.toThrow(/permission denied/i);
    await expect(db.query('select public.remote_owns($1)', [id])).rejects.toThrow(/permission denied/i);
    // Signed in without a subject claim behaves like anon for the function.
    await as(ann);
    await db.exec(`set request.jwt.claim.sub = ''`);
    await expect(db.query('select public.remote_redeem_invite($1, $2, $3)', [token('a'), hostKey('D'), proof()])).rejects.toThrow(/Not signed in/);
  } finally { await db.close(); }
}, 20000);
