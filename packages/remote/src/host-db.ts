// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { BuiltinRoleId } from './permissions';

export interface MemberRecord {
  /** The device's public key, which is also what it proves at every connection. */
  clientKey: string;
  name: string;
  role: BuiltinRoleId;
  addedAt: number;
  lastSeen?: number;
}

export interface InviteRecord {
  id: string;
  role: BuiltinRoleId;
  label: string;
  expires: number;
  /** When a pairing used the invite; an invite works once. */
  used?: number;
}

export interface AuditRecord {
  id?: number;
  at: number;
  type: string;
  clientKey?: string;
  name?: string;
  command?: string;
  reason?: string;
  detail?: string;
}

interface HostDb extends DBSchema {
  members: { key: string; value: MemberRecord };
  invites: { key: string; value: InviteRecord };
  audit: { key: number; value: AuditRecord };
}

export type HostDatabase = IDBPDatabase<HostDb>;

/** The host's local store for LAN mode: members, invites and the audit log. It never leaves this browser profile. */
export const openHostDb = (name = 'dsdweb-remote-host'): Promise<HostDatabase> => openDB<HostDb>(name, 1, {
  upgrade(db) {
    db.createObjectStore('members', { keyPath: 'clientKey' });
    db.createObjectStore('invites', { keyPath: 'id' });
    db.createObjectStore('audit', { keyPath: 'id', autoIncrement: true });
  },
});
