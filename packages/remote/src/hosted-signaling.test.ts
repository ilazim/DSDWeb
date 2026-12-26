// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { inviteTokenHash } from './device-claim';
import { openHostDb } from './host-db';
import { HostService } from './host-service';
import { serveHostedReceiverMailbox, type HostedReceiverOffer } from './hosted-signaling';
import { generateIdentity } from './identity';

const receiver = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';
const attempt = '9c898756-720f-43c6-a4ad-24136e7e6e1c';
const inviteId = 'fixture-receiver-invite';

function mailboxWith(offers: HostedReceiverOffer[]) {
  return {
    takeOffers: vi.fn(async () => offers), finish: vi.fn(async () => true),
    revoke: vi.fn(async () => {}), active: vi.fn(async () => true), answered: vi.fn(async () => true),
  };
}

test('a direct-only poller denies relay before any local invite lookup or admission', async () => {
  const db = await openHostDb('hosted-signaling-direct-only');
  const service = new HostService({ db, identity: await generateIdentity(), command: async () => ({}) });
  const digest = await inviteTokenHash(inviteId);
  const mailbox = mailboxWith([{ id: attempt, invite_digest: digest, relay: true, offer: 'not consumed' }]);
  const findInvite = vi.spyOn(service.invites, 'hostedId');
  const answer = vi.spyOn(service, 'answerHostedInvite');
  service.setEnabled(true);
  await service.invites.add({ id: inviteId, label: 'Receiver', role: 'listener', expires: null, maxUses: 1,
    boundAccess: true, routes: { mailbox: receiver, digest } });
  const stop = serveHostedReceiverMailbox(service, receiver, mailbox, { onStatus: vi.fn(), issuing: false });
  try {
    await vi.waitFor(() => expect(mailbox.finish).toHaveBeenCalledExactlyOnceWith(attempt, digest, null, null, undefined, expect.any(AbortSignal)));
    expect(findInvite).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(mailbox.active).not.toHaveBeenCalled();
    expect(await service.members.list()).toEqual([]);
    expect((await service.invites.get(inviteId))?.useCount).toBeUndefined();
  } finally { stop(); service.close(); db.close(); }
});

test.each([false, true])('the shared poller forwards attempt and member scope, drains revocation, and aborts on stop (relay=%s)', async (useRelay) => {
  const db = await openHostDb(`hosted-signaling-publish-${useRelay}`);
  const identity = await generateIdentity();
  const service = new HostService({ db, identity, command: async () => ({}) });
  const digest = await inviteTokenHash(inviteId);
  const revoked = await inviteTokenHash('retired-invite');
  const scope = await inviteTokenHash(`${digest}:${identity.publicKey}`);
  const mailbox = mailboxWith([{ id: attempt, invite_digest: digest, relay: useRelay, offer: 'opaque signed offer' }]);
  const member = { clientKey: identity.publicKey, name: 'Guest', role: 'listener', addedAt: 1, expiresAt: 60_000 };
  const relayServer = { urls: 'turn:relay.example:3478' };
  const relay = vi.fn(async () => relayServer);
  const onStatus = vi.fn();
  const answer = vi.spyOn(service, 'answerHostedInvite').mockImplementation(async (_offer, _receiver, pairing) => {
    if (!await pairing.active() || await pairing.relay?.(member) !== (useRelay ? relayServer : undefined)
      || !await pairing.publish('answer', member) || !await pairing.answered()) {
      throw new Error('Unexpected adapter result.');
    }
    return 'answer';
  });
  await service.invites.queueMailboxRevoke(receiver, revoked);
  await service.invites.add({ id: inviteId, label: 'Receiver', role: 'listener', expires: null, boundAccess: true, routes: { mailbox: receiver, digest } });
  service.setEnabled(true);
  const stop = serveHostedReceiverMailbox(service, receiver, mailbox, { onStatus, issuing: false, relay: useRelay ? relay : undefined });
  try {
    await vi.waitFor(() => expect(mailbox.answered).toHaveBeenCalledOnce());
    expect(mailbox.revoke).toHaveBeenCalledExactlyOnceWith(revoked, expect.any(AbortSignal));
    expect(await service.invites.pendingMailboxRevokes(receiver)).toEqual([]);
    expect(mailbox.takeOffers).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), 8);
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(true);
    expect(answer).toHaveBeenCalledExactlyOnceWith('opaque signed offer', receiver,
      expect.objectContaining({ attempt, inviteId, useRelay }));
    expect(mailbox.active).toHaveBeenCalledExactlyOnceWith(attempt, digest, expect.any(AbortSignal));
    if (useRelay) expect(relay).toHaveBeenCalledExactlyOnceWith(attempt, digest, scope, member.expiresAt, expect.any(AbortSignal));
    else expect(relay).not.toHaveBeenCalled();
    expect(mailbox.finish).toHaveBeenCalledExactlyOnceWith(attempt, digest, 'answer', scope, member.expiresAt, expect.any(AbortSignal));
    expect(mailbox.answered).toHaveBeenCalledExactlyOnceWith(attempt, digest, expect.any(AbortSignal));
    stop();
    expect(answer.mock.calls[0]![2].signal.aborted).toBe(true);
  } finally { stop(); service.close(); db.close(); }
});
