// SPDX-License-Identifier: GPL-3.0-or-later
import type { HostDatabase, InviteRecord, MemberBan, MemberRecord } from './host-db';
import { receiverMailboxSchema } from './invite';
import { customRoleSchema, isBuiltinRoleId, parseRoleId, type RolesStore } from './roles';
import { publicKeySchema } from './protocol';

const clean = (text: string, fallback: string) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64) || fallback;
const deviceBanId = (key: string) => `device:${key}`;
const accountBanId = (userId: string) => `account:${userId}`;

async function hasBan(store: Pick<HostDatabase, 'get'>, clientKey: string, userId?: string) {
  if (await store.get('bans', deviceBanId(clientKey))) return true;
  return Boolean(userId && await store.get('bans', accountBanId(userId)));
}

export interface MemberInput {
  clientKey: string;
  name: string;
  role: string;
  /** Membership deadline, in ms since the epoch. */
  expiresAt?: number;
  inviteId?: string;
  inviteName?: string;
  /** Members listed by the account directory carry the definition of a custom role with them. */
  source?: 'internet';
  userId?: string;
  roleDef?: unknown;
}

export class MembersStore {
  constructor(private readonly db: HostDatabase, private readonly now: () => number = Date.now, private readonly roles?: RolesStore) {}

  async list(): Promise<MemberRecord[]> {
    return (await this.db.getAll('members')).sort((a, b) => a.addedAt - b.addedAt);
  }

  get(clientKey: string): Promise<MemberRecord | undefined> { return this.db.get('members', clientKey); }

  isBanned(clientKey: string, userId?: string) { return hasBan(this.db, clientKey, userId); }

  async bans() { return (await this.db.getAll('bans')).sort((a, b) => b.at - a.at); }

  /** Ban a LAN device or an internet account (including newly registered devices), removing its local memberships. */
  async ban(clientKey: string): Promise<{ ban: MemberBan; affected: string[] }> {
    const tx = this.db.transaction(['members', 'bans'], 'readwrite');
    const members = tx.objectStore('members');
    const member = await members.get(clientKey);
    if (!member) { await tx.done; throw new Error('The member is no longer registered.'); }
    const { userId, name } = member;
    const ban = { id: userId ? accountBanId(userId) : deviceBanId(clientKey), clientKey, name, at: this.now(), ...(userId ? { userId } : {}) };
    await tx.objectStore('bans').put(ban);
    const affected = userId ? (await members.getAll()).filter((row) => row.userId === userId).map((row) => row.clientKey) : [clientKey];
    for (const key of affected) await members.delete(key);
    await tx.done;
    return { ban, affected };
  }

  unban(id: string) { return this.db.delete('bans', id); }

  /** Whether `role` can be given to a member: a built-in role, a stored custom role (LAN), or a valid definition that came with an internet member. */
  async #check(role: string, source: 'internet' | undefined, roleDef: unknown): Promise<MemberRecord['roleDef']> {
    parseRoleId(role);
    if (isBuiltinRoleId(role)) return undefined;
    if (source === 'internet') return customRoleSchema.parse(roleDef);
    if (!this.roles || !(await this.roles.get(role))) throw new TypeError('Unknown role.');
    return undefined;
  }

  /** Adds a device, or changes the name and role of one that is already a member. */
  async put(member: MemberInput): Promise<MemberRecord> {
    const clientKey = publicKeySchema.parse(member.clientKey);
    const roleDef = await this.#check(member.role, member.source, member.roleDef);
    if (member.expiresAt !== undefined && !Number.isSafeInteger(member.expiresAt)) throw new TypeError('Invalid expiry.');
    const tx = this.db.transaction(['members', 'bans'], 'readwrite');
    const bans = tx.objectStore('bans');
    const members = tx.objectStore('members');
    const blocked = await bans.get(deviceBanId(clientKey)) || (member.userId && await bans.get(accountBanId(member.userId)));
    const existing = await members.get(clientKey);
    if (blocked || existing?.receiverInvite) {
      await tx.done;
      throw new Error(blocked ? 'This member is banned by the host.' : 'This device is bound to a receiver invite.');
    }
    const record: MemberRecord = {
      clientKey, role: member.role, name: clean(member.name, 'Device'), addedAt: existing?.addedAt ?? this.now(),
      ...(existing?.lastSeen === undefined ? {} : { lastSeen: existing.lastSeen }),
      ...(member.expiresAt === undefined ? {} : { expiresAt: member.expiresAt }),
      ...(member.inviteId ? { inviteId: member.inviteId } : {}),
      ...(member.inviteName ? { inviteName: member.inviteName } : {}),
      ...(member.source ? { source: member.source } : {}),
      ...(member.userId ? { userId: member.userId } : {}),
      ...(roleDef ? { roleDef } : {}),
    };
    await members.put(record);
    await tx.done;
    return record;
  }

  /** Spends a LAN invite and registers the device together, so a failed write never spends the invite. */
  async admitLan(clientKey: string, name: string, inviteId?: string): Promise<{ member: MemberRecord; changed: boolean }> {
    return this.#admit(clientKey, name, inviteId);
  }

  /** Hosted signaling supplies its verified receiver ID; the local transaction still owns admission. */
  async admitHostedInvite(clientKey: string, name: string, inviteId: string, mailbox: string, reconnectOnly = false): Promise<{ member: MemberRecord; changed: boolean }> {
    return this.#admit(clientKey, name, inviteId, mailbox, reconnectOnly);
  }

  async #admit(clientKey: string, name: string, inviteId?: string, mailbox?: string, reconnectOnly = false): Promise<{ member: MemberRecord; changed: boolean }> {
    publicKeySchema.parse(clientKey);
    const tx = this.db.transaction(['members', 'bans', 'invites', 'roles'], 'readwrite');
    const members = tx.objectStore('members');
    const invites = tx.objectStore('invites');
    const now = this.now();
    const before = await members.get(clientKey);
    const binding = before?.boundInvite && before.inviteId ? await invites.get(before.inviteId) : undefined;
    const revoked = before?.boundInvite && !binding;
    const current = before && !revoked && !this.expired(before) ? before : undefined;
    const invite = inviteId === undefined ? undefined : await invites.get(inviteId);
    const routes = (invite ?? binding)?.routes;
    const used = invite?.usedBy?.includes(clientKey) ?? false;
    let reason: string | undefined;
    if (await tx.objectStore('bans').get(deviceBanId(clientKey))) reason = 'This device is banned by the host.';
    else if (before?.source) reason = 'This device does not have a LAN role.';
    else if (mailbox !== undefined ? invite?.routes?.mailbox !== mailbox : routes && !routes.lan) reason = 'This invite is not available on this route.';
    else if ((before?.receiverInvite && inviteId !== undefined && before.inviteId !== inviteId)
      || (invite?.routes && before && before.inviteId !== inviteId)) reason = 'This device is bound to another invite.';
    else if (reconnectOnly && (!used || !current || current.inviteId !== inviteId)) reason = 'The device is not an active member.';
    else if (inviteId && (!invite || inviteExpired(invite, now)
      || (used ? !current || ((invite.boundAccess || current.boundInvite) && current.inviteId !== invite.id) : usedUp(invite)))) {
      reason = 'The invite is unknown, already used or expired.';
    } else if (!invite && !current) reason = 'This device has no invite and is not a member.';
    const role = invite && !used ? invite.role : current?.role;
    if (!reason && (!role || (!isBuiltinRoleId(role) && !(await tx.objectStore('roles').get(role))))) {
      reason = 'This device does not have a LAN role.';
    }
    if (reason || !role) { await tx.done; throw new Error(reason ?? 'This device does not have a LAN role.'); }
    const deviceName = clean(name, 'Device');
    if (current && (!invite || used)) {
      const member = { ...current, name: deviceName };
      if (deviceName !== current.name) await members.put(member);
      await tx.done;
      return { member, changed: false };
    }

    const guestDeadline = invite?.guestSeconds ? now + invite.guestSeconds * 1000 : undefined;
    const deadline = invite?.boundAccess
      ? Math.min(invite.expires ?? Infinity, guestDeadline ?? Infinity)
      : current?.expiresAt ?? (current ? undefined : guestDeadline);
    const member: MemberRecord = { clientKey, name: deviceName, role, addedAt: before?.addedAt ?? now,
      ...(before?.lastSeen !== undefined && { lastSeen: before.lastSeen }),
      ...(deadline !== undefined && Number.isFinite(deadline) && { expiresAt: deadline }),
      ...(invite && { inviteId: invite.id }), ...(invite?.boundAccess && { boundInvite: true }),
      ...(invite?.routes && { receiverInvite: true }) };
    await members.put(member);
    if (invite) await invites.put(useInvite(invite, clientKey, now));
    await tx.done;
    return { member, changed: true };
  }

  async setRole(clientKey: string, role: string): Promise<MemberRecord | undefined> {
    await this.#check(role, undefined, undefined);
    const tx = this.db.transaction('members', 'readwrite');
    const existing = await tx.store.get(clientKey);
    if (!existing) { await tx.done; return undefined; }
    const { roleDef: _old, ...rest } = existing;
    const record: MemberRecord = { ...rest, role };
    await tx.store.put(record);
    await tx.done;
    return record;
  }

  async touch(clientKey: string, at = this.now()): Promise<void> {
    const tx = this.db.transaction('members', 'readwrite');
    const existing = await tx.store.get(clientKey);
    if (existing) await tx.store.put({ ...existing, lastSeen: at });
    await tx.done;
  }

  async remove(clientKey: string): Promise<boolean> {
    const tx = this.db.transaction('members', 'readwrite');
    const existing = await tx.store.get(clientKey);
    if (existing) await tx.store.delete(clientKey);
    await tx.done;
    return Boolean(existing);
  }

  /** Do not delete a replacement membership when an old connection reaches its deadline. */
  async removeExpired(clientKey: string) {
    const tx = this.db.transaction('members', 'readwrite');
    const existing = await tx.store.get(clientKey);
    if (existing && this.expired(existing)) await tx.store.delete(clientKey);
    await tx.done;
  }

  async removeInternetInvite(inviteId: string) {
    const tx = this.db.transaction('members', 'readwrite');
    for (const member of await tx.store.getAll()) {
      if (member.source === 'internet' && member.inviteId === inviteId) await tx.store.delete(member.clientKey);
    }
    await tx.done;
  }

  /** Whether the membership deadline has passed. */
  expired(member: MemberRecord): boolean { return member.expiresAt !== undefined && member.expiresAt <= this.now(); }
}

export const maxInviteUses = 100;
const usedUp = (invite: InviteRecord) => (invite.useCount ?? (invite.used ? 1 : 0)) >= (invite.maxUses ?? 1);
const inviteExpired = (invite: InviteRecord, now: number) => invite.expires !== null && invite.expires <= now;
const useInvite = (invite: InviteRecord, clientKey: string, now: number): InviteRecord => {
  const useCount = (invite.useCount ?? (invite.used ? 1 : 0)) + 1;
  return { ...invite, useCount, usedBy: [...(invite.usedBy ?? []), clientKey].slice(-maxInviteUses),
    ...(useCount >= (invite.maxUses ?? 1) ? { used: now } : {}) };
};

/** Invites the host has issued: good until they expire or their use limit is reached. A device that already used one costs no further use. */
export class InviteStore {
  constructor(private readonly db: HostDatabase, private readonly now: () => number = Date.now) {}

  async add(invite: Omit<InviteRecord, 'used' | 'useCount' | 'usedBy'>): Promise<void> {
    const maxUses = invite.maxUses ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > maxInviteUses) throw new RangeError('Invalid use limit.');
    if (invite.guestSeconds !== undefined && (!Number.isInteger(invite.guestSeconds) || invite.guestSeconds < 60 || invite.guestSeconds > 30 * 86400)) {
      throw new RangeError('Invalid guest duration.');
    }
    if (invite.expires === null ? !invite.boundAccess : !Number.isSafeInteger(invite.expires)) throw new RangeError('Invalid invite expiry.');
    if (invite.routes && (!invite.boundAccess || (!invite.routes.lan && !invite.routes.mailbox)
      || (invite.routes.mailbox !== undefined && !receiverMailboxSchema.safeParse(invite.routes.mailbox).success))) throw new TypeError('Invalid receiver invite routes.');
    const inviteName = clean(invite.inviteName ?? '', '');
    const hostComment = (invite.hostComment ?? '').trim().slice(0, 500);
    const tx = this.db.transaction('invites', 'readwrite');
    // Expired invites are of no use to anyone; drop them as new ones are made.
    for (const old of await tx.store.getAll()) if (inviteExpired(old, this.now())) await tx.store.delete(old.id);
    await tx.store.add({ ...invite, inviteName, hostComment, maxUses });
    await tx.done;
  }

  /** Usable invites and new invites whose admitted devices can still be revoked. */
  async list(): Promise<InviteRecord[]> {
    return (await this.db.getAll('invites')).filter((invite) => !inviteExpired(invite, this.now()) && (invite.boundAccess || !usedUp(invite)))
      .sort((a, b) => (b.expires ?? Number.MAX_SAFE_INTEGER) - (a.expires ?? Number.MAX_SAFE_INTEGER));
  }

  get(id: string) { return this.db.get('invites', id); }

  async hostedId(mailbox: string, digest: string): Promise<string | undefined> {
    return (await this.db.getAll('invites')).find(({ routes }) => routes?.mailbox === mailbox && routes.digest === digest)?.id;
  }

  async hasHostedInvite(mailbox?: string): Promise<boolean> {
    const now = this.now();
    return (await this.db.getAll('invites')).some((invite) => {
      const { routes } = invite;
      return routes?.mailbox && routes.digest && (mailbox === undefined || routes.mailbox === mailbox) && !inviteExpired(invite, now);
    });
  }

  pendingMailboxRevokes(mailbox?: string) {
    const range = mailbox === undefined ? undefined : IDBKeyRange.bound([mailbox, ''], [mailbox, '\uffff']);
    return this.db.getAllKeys('mailboxRevokes', range);
  }

  clearMailboxRevoke(mailbox: string, digest: string) { return this.db.delete('mailboxRevokes', [mailbox, digest]); }

  queueMailboxRevoke(mailbox: string, digest: string) { return this.db.put('mailboxRevokes', true, [mailbox, digest]); }

  /** Revokes an invite and deletes only memberships still bound to it. */
  async remove(id: string): Promise<boolean> {
    const tx = this.db.transaction(['invites', 'members', 'mailboxRevokes'], 'readwrite');
    const invites = tx.objectStore('invites');
    const existing = await invites.get(id);
    if (existing) await invites.delete(id);
    const { mailbox, digest } = existing?.routes ?? {};
    if (mailbox && digest) await tx.objectStore('mailboxRevokes').put(true, [mailbox, digest]);
    const members = tx.objectStore('members');
    if (existing?.boundAccess) for (const clientKey of existing.usedBy ?? []) {
      const member = await members.get(clientKey);
      if (member?.boundInvite && member.inviteId === id) await members.delete(clientKey);
    }
    await tx.done;
    return Boolean(existing);
  }

  /** The invite if it exists, has not expired and is not used up (or `clientKey` already used it). */
  async check(id: string, clientKey?: string): Promise<InviteRecord | undefined> {
    const invite = await this.db.get('invites', id);
    if (!invite || inviteExpired(invite, this.now())) return undefined;
    return !usedUp(invite) || (clientKey !== undefined && invite.usedBy?.includes(clientKey)) ? invite : undefined;
  }

  /** Uses the invite for a device; undefined if it was unknown, expired or used up. The same device again uses nothing. */
  async consume(id: string, clientKey: string): Promise<InviteRecord | undefined> {
    const tx = this.db.transaction('invites', 'readwrite');
    const invite = await tx.store.get(id);
    let result: InviteRecord | undefined;
    if (invite && !invite.routes && !inviteExpired(invite, this.now())) {
      if (invite.usedBy?.includes(clientKey)) result = invite;
      else if (!usedUp(invite)) {
        result = useInvite(invite, clientKey, this.now());
        await tx.store.put(result);
      }
    }
    await tx.done;
    return result;
  }
}
