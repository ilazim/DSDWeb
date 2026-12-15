// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import type { HostDatabase, InviteRecord, MemberRecord } from './host-db';
import { builtinRoles } from './permissions';
import { publicKeySchema } from './protocol';

const roleId = z.enum(Object.keys(builtinRoles) as [keyof typeof builtinRoles, ...(keyof typeof builtinRoles)[]]);
const clean = (text: string, fallback: string) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64) || fallback;

export class MembersStore {
  constructor(private readonly db: HostDatabase, private readonly now: () => number = Date.now) {}

  async list(): Promise<MemberRecord[]> {
    return (await this.db.getAll('members')).sort((a, b) => a.addedAt - b.addedAt);
  }

  get(clientKey: string): Promise<MemberRecord | undefined> { return this.db.get('members', clientKey); }

  /** Adds a device, or changes the name and role of one that is already a member. */
  async put(member: { clientKey: string; name: string; role: MemberRecord['role'] }): Promise<MemberRecord> {
    const clientKey = publicKeySchema.parse(member.clientKey);
    const role = roleId.parse(member.role);
    const tx = this.db.transaction('members', 'readwrite');
    const existing = await tx.store.get(clientKey);
    const record: MemberRecord = {
      clientKey, role, name: clean(member.name, 'Device'), addedAt: existing?.addedAt ?? this.now(),
      ...(existing?.lastSeen === undefined ? {} : { lastSeen: existing.lastSeen }),
    };
    await tx.store.put(record);
    await tx.done;
    return record;
  }

  async setRole(clientKey: string, role: MemberRecord['role']): Promise<MemberRecord | undefined> {
    const parsed = roleId.parse(role);
    const tx = this.db.transaction('members', 'readwrite');
    const existing = await tx.store.get(clientKey);
    if (!existing) { await tx.done; return undefined; }
    const record = { ...existing, role: parsed };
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
}

/** Invites the host has issued. An invite is good for one pairing and until it expires. */
export class InviteStore {
  constructor(private readonly db: HostDatabase, private readonly now: () => number = Date.now) {}

  async add(invite: Omit<InviteRecord, 'used'>): Promise<void> {
    const tx = this.db.transaction('invites', 'readwrite');
    // Expired invites are of no use to anyone; drop them as new ones are made.
    for (const old of await tx.store.getAll()) if (old.expires <= this.now()) await tx.store.delete(old.id);
    await tx.store.put({ ...invite });
    await tx.done;
  }

  /** The invite if it exists, has not expired and has not been used. */
  async check(id: string): Promise<InviteRecord | undefined> {
    const invite = await this.db.get('invites', id);
    return invite && !invite.used && invite.expires > this.now() ? invite : undefined;
  }

  /** Marks an invite used; false if it was unknown, expired or already used. */
  async consume(id: string): Promise<InviteRecord | undefined> {
    const tx = this.db.transaction('invites', 'readwrite');
    const invite = await tx.store.get(id);
    const valid = invite && !invite.used && invite.expires > this.now();
    if (valid) await tx.store.put({ ...invite, used: this.now() });
    await tx.done;
    return valid ? invite : undefined;
  }
}
