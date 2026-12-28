// SPDX-License-Identifier: GPL-3.0-or-later
import type { HostDatabase, InviteRecord } from '../../packages/remote/src/host-db';

const pendingPublish = (receiver: string) => `publish:${receiver}`;

export async function bindHostedProfile(db: HostDatabase, binding: string) {
  // A non-UUID scope is never read by the hosted poller. Commit this marker
  // before creating any publish intent for the configured project/receiver.
  const scope = 'standalone-hosted-binding';
  const tx = db.transaction('mailboxRevokes', 'readwrite', { durability: 'strict' });
  const [existing] = await tx.store.getAllKeys(IDBKeyRange.bound([scope, ''], [scope, '\uffff']));
  if (existing === undefined) await tx.store.add(true, [scope, binding]);
  await tx.done;
  if (existing !== undefined && existing[1] !== binding) throw new Error('The private profile is bound to a different hosted receiver.');
}

/** A pending publication is not an invite. Keep it out of the poller's live revoke queue. */
export async function recoverHostedPublishes(db: HostDatabase, receiver: string) {
  const tx = db.transaction('mailboxRevokes', 'readwrite', { durability: 'strict' });
  const scope = pendingPublish(receiver);
  const intents = await tx.store.getAllKeys(IDBKeyRange.bound([scope, ''], [scope, '\uffff']));
  for (const key of intents) {
    await tx.store.put(true, [receiver, key[1]]);
    await tx.store.delete(key);
  }
  await tx.done;
}

/** Abort uncertain publication with a durable revoke. Activate only a confirmed, still-current invite. */
export async function publishHostedGrant(db: HostDatabase, invite: InviteRecord,
  publish: (digest: string, expires: number) => Promise<boolean>, canActivate = () => true): Promise<boolean> {
  const { mailbox, digest } = invite.routes ?? {};
  if (!mailbox || !digest || invite.expires === null) throw new Error('Invalid hosted grant.');
  const intent: [string, string] = [pendingPublish(mailbox), digest];
  const prepare = db.transaction('mailboxRevokes', 'readwrite', { durability: 'strict' });
  await prepare.store.add(true, intent);
  await prepare.done;

  try {
    if (await publish(digest, invite.expires) && invite.expires > Date.now() && canActivate()) {
      const tx = db.transaction(['invites', 'mailboxRevokes'], 'readwrite', { durability: 'strict' });
      const invites = tx.objectStore('invites');
      const revokes = tx.objectStore('mailboxRevokes');
      if (await invites.count() === 0 && await revokes.get(intent)) {
        await invites.add(invite);
        await revokes.delete(intent);
        await tx.done;
        return true;
      }
      await tx.done;
    }
  } catch { /* The backend may have committed before the response was lost. */ }

  // If cleanup itself fails, the committed marker is still recovered on startup.
  await recoverHostedPublishes(db, mailbox);
  return false;
}
