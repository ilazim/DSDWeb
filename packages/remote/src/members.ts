// SPDX-License-Identifier: GPL-3.0-or-later
import type { HostDatabase, InviteRecord, MemberBan, MemberRecord } from './host-db';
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
  /** Guests: ms since the epoch. */
  expiresAt?: number;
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
    if (blocked) { await tx.done; throw new Error('This member is banned by the host.'); }
    const existing = await members.get(clientKey);
    const record: MemberRecord = {
      clientKey, role: member.role, name: clean(member.name, 'Device'), addedAt: existing?.addedAt ?? this.now(),
      ...(existing?.lastSeen === undefined ? {} : { lastSeen: existing.lastSeen }),
      ...(member.expiresAt === undefined ? {} : { expiresAt: member.expiresAt }),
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
    publicKeySchema.parse(clientKey);
    const tx = this.db.transaction(['members', 'bans', 'invites', 'roles'], 'readwrite');
    const members = tx.objectStore('members');
    const invites = tx.objectStore('invites');
    const now = this.now();
    const before = await members.get(clientKey);
    const current = before && !this.expired(before) ? before : undefined;
    const invite = inviteId === undefined ? undefined : await invites.get(inviteId);
    const used = invite?.usedBy?.includes(clientKey) ?? false;
    let reason: string | undefined;
    if (await tx.objectStore('bans').get(deviceBanId(clientKey))) reason = 'This device is banned by the host.';
    else if (before?.source) reason = 'This device does not have a LAN role.';
    else if (inviteId && (!invite || invite.expires <= now || (used ? !current : usedUp(invite)))) {
      reason = 'The invite is unknown, already used or expired.';
    } else if (!invite && !current) reason = 'This device has no invite and is not a member.';
    const role = invite && !used ? invite.role : current?.role;
    if (!reason && (!role || (!isBuiltinRoleId(role) && !(await tx.objectStore('roles').get(role))))) {
      reason = 'This device does not have a LAN role.';
    }
    if (reason || !role) { await tx.done; throw new Error(reason ?? 'This device does not have a LAN role.'); }
    if (current && (!invite || used)) { await tx.done; return { member: current, changed: false }; }

    const expiresAt = invite?.guestSeconds && (!current || current.expiresAt !== undefined)
      ? (current?.expiresAt ?? now + invite.guestSeconds * 1000) : current?.expiresAt;
    const member: MemberRecord = { clientKey, name: clean(name, 'Device'), role, addedAt: before?.addedAt ?? now,
      ...(before?.lastSeen !== undefined && { lastSeen: before.lastSeen }), ...(expiresAt !== undefined && { expiresAt }) };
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

  /** Whether the membership has ended (guests). */
  expired(member: MemberRecord): boolean { return member.expiresAt !== undefined && member.expiresAt <= this.now(); }
}

export const maxInviteUses = 100;
const usedUp = (invite: InviteRecord) => (invite.useCount ?? (invite.used ? 1 : 0)) >= (invite.maxUses ?? 1);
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
    const tx = this.db.transaction('invites', 'readwrite');
    // Expired invites are of no use to anyone; drop them as new ones are made.
    for (const old of await tx.store.getAll()) if (old.expires <= this.now()) await tx.store.delete(old.id);
    await tx.store.put({ ...invite, maxUses });
    await tx.done;
  }

  /** Invites that can still be used, newest first. */
  async list(): Promise<InviteRecord[]> {
    return (await this.db.getAll('invites')).filter((invite) => invite.expires > this.now() && !usedUp(invite)).sort((a, b) => b.expires - a.expires);
  }

  /** Revokes an invite. */
  async remove(id: string): Promise<boolean> {
    const tx = this.db.transaction('invites', 'readwrite');
    const existing = await tx.store.get(id);
    if (existing) await tx.store.delete(id);
    await tx.done;
    return Boolean(existing);
  }

  /** The invite if it exists, has not expired and is not used up (or `clientKey` already used it). */
  async check(id: string, clientKey?: string): Promise<InviteRecord | undefined> {
    const invite = await this.db.get('invites', id);
    if (!invite || invite.expires <= this.now()) return undefined;
    return !usedUp(invite) || (clientKey !== undefined && invite.usedBy?.includes(clientKey)) ? invite : undefined;
  }

  /** Uses the invite for a device; undefined if it was unknown, expired or used up. The same device again uses nothing. */
  async consume(id: string, clientKey: string): Promise<InviteRecord | undefined> {
    const tx = this.db.transaction('invites', 'readwrite');
    const invite = await tx.store.get(id);
    let result: InviteRecord | undefined;
    if (invite && invite.expires > this.now()) {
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
