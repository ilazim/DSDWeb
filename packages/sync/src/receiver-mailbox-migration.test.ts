// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { expect, test } from 'vitest';
import { generateIdentity } from '../../remote/src/identity';
import { openRemoteTestDatabase } from '../test/remote-database';
import type { RemoteRelayCredentials } from './remote-directory';

const owner = 'o'.repeat(43);
const other = 'p'.repeat(43);
const guest = 'g'.repeat(43);
const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
const token = 'fixture-token-invite';
const digest = digestOf(token);
const offer = 'dsdweb-pair1.fixture';
const answer = 'dsdweb1.fixture';
const scope = 'a'.repeat(64);

async function setup(beforeMigration?: string) {
  const db = await openRemoteTestDatabase(beforeMigration);
  const rpc = async <T = unknown>(name: string, ...args: unknown[]) => (await db.query<{ result: T }>(
    `select public.remote_${name}(${args.map((_, index) => `$${index + 1}`).join(', ')}) as result`, args,
  )).rows[0].result;
  try {
    const { publicKey } = await generateIdentity();
    await db.exec('set role anon');
    const register = (credential: string) => rpc<{ id: string }>('host_register', credential, publicKey, 'Mailbox fixture');
    const { id } = await register(owner);
    const { id: otherId } = await register(other);
    const publish = (deadline: string | null = null) => rpc('receiver_publish', id, owner, publicKey, digest, deadline);
    const open = (credential = guest, relay = false, receiver = id) => rpc<{ id: string } | null>('receiver_open_attempt', receiver, publicKey, token, credential, relay);
    const submit = (attempt: string, credential = guest, description = offer, receiver = id) => rpc('receiver_submit_offer', receiver, attempt, credential, description);
    const take = () => rpc('receiver_take_offers', id, owner);
    const active = (attempt: string) => rpc('receiver_claim_active', id, owner, attempt, digest);
    const finish = (attempt: string, deadline: string | null = null, body: string | null = answer) =>
      rpc('receiver_finish', id, owner, attempt, digest, body, deadline, body ? scope : null);
    const read = (attempt: string, credential = guest, receiver = id) => rpc('receiver_read_answer', receiver, attempt, credential);
    const cancel = (attempt: string | null, credential = guest, receiver = id) => rpc('receiver_cancel', receiver, attempt, credential);
    const guestRelay = (attempt: string, credential = guest, receiver = id) =>
      rpc<RemoteRelayCredentials | null>('receiver_guest_relay', receiver, attempt, credential);
    const hostRelay = (attempt: string, deadline: string | null, credential = owner) =>
      rpc<RemoteRelayCredentials | null>('receiver_host_relay', id, credential, attempt, digest, scope, deadline);
    const configureRelay = () => db.transaction(async (tx) => {
      await tx.exec('set local role none');
      await tx.query('insert into remote_relay_private.config (hostname, auth_secret) values ($1, $2)', ['relay.example.test', 't'.repeat(43)]);
      await tx.query('insert into remote_relay_private.receivers (server_id) values ($1)', [id]);
    });
    return { db, rpc, id, otherId, publicKey, publish, open, submit, take, active, finish, read, cancel, configureRelay, hostRelay, guestRelay };
  } catch (error) { await db.close(); throw error; }
}

test('the mailbox scopes owner and guest operations, deduplicates offers and invalidates queued and in-flight attempts', async () => {
  const { db, rpc, id, otherId, publicKey, publish, open, submit, take, active, finish, read, cancel } = await setup();
  try {
    await expect(db.query('select * from remote_mailbox_private.attempts')).rejects.toThrow(/permission denied/);
    await expect(rpc('receiver_take_offers', id, other)).rejects.toThrow(/owner/);
    expect(await rpc('receiver_publish', id, owner, 'different', digest, null)).toBe(false);
    expect(await open()).toBeNull();
    expect(await publish()).toBe(true);
    expect(await publish()).toBe(true);
    expect(await publish(new Date(Date.now() + 60_000).toISOString())).toBe(false);
    expect(await open(guest, false, otherId)).toBeNull();
    const first = (await open())!.id;
    expect(await open()).toEqual({ id: first });
    expect(await open(guest, true)).toBeNull();
    expect(await submit(first, owner)).toBe(false);
    expect(await submit(first, guest, offer, otherId)).toBe(false);
    expect(await submit(first, guest, `dsdweb-pair1.${'x'.repeat(16384)}`)).toBe(false);
    expect(await submit(first)).toBe(true);
    expect(await submit(first)).toBe(true);
    expect(await submit(first, guest, 'dsdweb-pair1.replacement')).toBe(false);
    await cancel(first, other);
    await cancel(first, guest, otherId);
    expect(await take()).toEqual([{ id: first, invite_digest: digest, relay: false, offer }]);
    expect(await take()).toEqual([]);
    expect(await active(first)).toBe(true);
    expect(await read(first, other)).toBeNull();
    expect(await finish(first)).toBe(true);
    expect(await read(first)).toEqual({ state: 'answered', answer });
    await cancel(first, guest, otherId);
    expect(await read(first)).toEqual({ state: 'answered', answer });
    await cancel(first);
    expect(await open()).toBeNull();
    expect(await submit(first)).toBe(false);
    expect(await read(first)).toEqual({ state: 'cancelled', answer: null });

    const claimed = (await open(other))!.id;
    const queued = (await open(owner))!.id;
    expect(await submit(claimed, other)).toBe(true);
    expect(await take()).toHaveLength(1);
    expect(await submit(queued, owner)).toBe(true);
    await expect(rpc('receiver_revoke', id, other, digest)).rejects.toThrow(/owner/);
    expect(await active(claimed)).toBe(true);
    await rpc('receiver_revoke', id, owner, digest);
    expect(await active(claimed)).toBe(false);
    expect(await finish(claimed)).toBe(false);
    expect(await read(queued, owner)).toBeNull();
    expect(await take()).toEqual([]);
    expect(await open(other)).toBeNull();
    expect(await publish()).toBe(false);
  } finally { await db.close(); }
}, 20_000);

test('expired and cancelled attempts cannot be requeued, and expired signaling rows are purged by the owner', async () => {
  const { db, rpc, id, publicKey, publish, open, submit, take, active, finish, read, cancel } = await setup();
  try {
    expect(await rpc('receiver_publish', id, owner, publicKey, digest, new Date(Date.now() - 1000).toISOString())).toBe(false);
    await publish(new Date(Date.now() + 60_000).toISOString());
    const queued = (await open())!.id;
    await submit(queued);
    await cancel(null, guest);
    expect(await take()).toEqual([]);
    expect(await submit(queued)).toBe(false);
    const claimed = (await open(other))!.id;
    await submit(claimed, other);
    expect(await take()).toHaveLength(1);
    await cancel(claimed, other);
    expect(await active(claimed)).toBe(false);
    expect(await finish(claimed)).toBe(false);
    await db.transaction(async (tx) => {
      await tx.exec('set local role none');
      const valid = await tx.query<{ within_invite: boolean }>(`select a.expires_at <= i.expires_at as within_invite
        from remote_mailbox_private.attempts a join remote_mailbox_private.invites i
        on i.receiver = a.receiver and i.digest = a.invite_digest`);
      expect(valid.rows).toEqual([{ within_invite: true }, { within_invite: true }]);
      await tx.exec(`update remote_mailbox_private.attempts set expires_at = now() - interval '1 second'`);
    });
    expect(await read(queued)).toBeNull();
    expect(await take()).toEqual([]);
    expect((await open())?.id).not.toBe(queued);
  } finally { await db.close(); }
}, 20_000);

test('relay requires a scoped approved receipt, caps expiry, and stops on cancellation', async () => {
  const { db, id, otherId, publish, open, submit, take, finish, cancel, configureRelay, hostRelay, guestRelay, rpc } = await setup();
  try {
    await publish();
    const direct = (await open())!.id;
    const relay = (await open(other, true))!.id;
    const until = new Date(Date.now() + 40_000).toISOString();
    await submit(direct);
    await submit(relay, other);
    await configureRelay();
    expect(await guestRelay(direct)).toBeNull();
    expect(await hostRelay(relay, until)).toBeNull();
    await take();
    expect(await guestRelay(direct)).toBeNull();
    expect(await hostRelay(direct, until)).toBeNull();
    await expect(hostRelay(relay, until, other)).rejects.toThrow(/owner/);
    await finish(direct, until);
    expect(await guestRelay(direct, other)).toBeNull();
    expect(await guestRelay(direct, guest, otherId)).toBeNull();
    const client = await guestRelay(direct);
    const host = await hostRelay(relay, until);
    const deadline = Math.floor(Date.parse(until) / 1000);
    expect(client?.username).toMatch(new RegExp(`^${deadline}:[a-f0-9]{64}$`));
    expect(host?.username).toMatch(new RegExp(`^${deadline}:[a-f0-9]{64}$`));
    expect(client?.username).not.toEqual(host?.username);
    await cancel(null, guest);
    expect(await guestRelay(direct)).toBeNull();
    await rpc('receiver_revoke', id, owner, digest);
    expect(await hostRelay(relay, until)).toBeNull();
  } finally { await db.close(); }
}, 20_000);

// Start before the proof migration even when the reviewed SQL is already in the checkout.
const claimProofMigration = process.env.DSDWEB_TEST_CLAIM_PROOF_SQL;
test.skipIf(!claimProofMigration)('the claim-proof migration preserves issued unified access and existing legacy grants', async () => {
  const { db, rpc, id, publicKey, publish, open, submit, take, finish, read } = await setup(basename(claimProofMigration!));
  const legacyToken = 'legacy-fixture-token-01';
  const legacyDevice = (await generateIdentity()).publicKey;
  const anotherDevice = (await generateIdentity()).publicKey;
  try {
    await rpc('host_create_invite_with_policy', id, owner, 'listener', createHash('sha256').update(legacyToken).digest(),
      24, 2, null, null, null);
    await expect(rpc('claim_invite', legacyToken, publicKey, legacyDevice, guest)).resolves.toMatchObject({ server_id: id });
    await publish();
    const attempt = (await open())!.id;
    await submit(attempt);
    await db.exec('reset role');
    await db.exec(readFileSync(claimProofMigration!, 'utf8'));
    await db.exec('set role anon');
    await expect(rpc('claim_invite', legacyToken, publicKey, legacyDevice, guest)).resolves.toMatchObject({ server_id: id });
    await expect(rpc('claim_invite', legacyToken, publicKey, anotherDevice, other)).rejects.toThrow(/Invalid or unavailable invite/);
    await expect(take()).resolves.toEqual([{ id: attempt, invite_digest: digest, relay: false, offer }]);
    await expect(finish(attempt)).resolves.toBe(true);
    await expect(read(attempt)).resolves.toEqual({ state: 'answered', answer });
    const next = (await open(other))!.id;
    await expect(submit(next, other)).resolves.toBe(true);
  } finally { await db.close(); }
}, 20_000);
