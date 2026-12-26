// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export interface MemberRecord {
  /** The device's public key, which is also what it proves at every connection. */
  clientKey: string;
  name: string;
  /** A built-in role id, or the id of a custom role (LAN: in the `roles` store; internet: `roleDef` is the snapshot). */
  role: string;
  addedAt: number;
  lastSeen?: number;
  /** The membership is over at this time (ms since the epoch). */
  expiresAt?: number;
  /** Host-only attribution. The key is the issued invite ID, not the device or grant ID. */
  inviteId?: string;
  inviteName?: string;
  /** Access ends when the issuing invite is revoked. */
  boundInvite?: true;
  /** When present, only the routes of this local receiver invite may reconnect the device. */
  receiverInvite?: true;
  /** `internet` members are listed by the account directory, which also decides their role and expiry. */
  source?: 'internet';
  /** The account that holds the device, for internet members. */
  userId?: string;
  roleDef?: { name: string; permissions: string[]; talkgroups?: number[]; mutedTalkgroups?: number[]; delaySeconds?: number; receivers?: string[] };
}

export interface InviteRecord {
  id: string;
  role: string;
  label: string;
  expires: number | null;
  inviteName?: string;
  hostComment?: string;
  /** Missing on older records, whose expiry only limits use of the key. */
  boundAccess?: true;
  /** When the invite was last used up; kept so that older records still read as used. */
  used?: number;
  /** How many devices may use it (default 1) and how many did. The same device pairing again uses nothing. */
  maxUses?: number;
  useCount?: number;
  usedBy?: string[];
  /** Guest invite: members it adds are removed this many seconds after they join. */
  guestSeconds?: number;
  /** Missing for legacy LAN invites. The mailbox is a receiver ID, not an admission authority. */
  routes?: { lan?: true; mailbox?: string; digest?: string };
}

export interface RoleRecord {
  id: string;
  name: string;
  permissions: string[];
  talkgroups?: number[];
  mutedTalkgroups?: number[];
  delaySeconds?: number;
  receivers?: string[];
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

export interface MemberBan {
  id: string;
  clientKey: string;
  userId?: string;
  name: string;
  at: number;
}

interface HostDb extends DBSchema {
  members: { key: string; value: MemberRecord };
  invites: { key: string; value: InviteRecord };
  mailboxRevokes: { key: [receiver: string, digest: string]; value: true };
  audit: { key: number; value: AuditRecord };
  roles: { key: string; value: RoleRecord };
  bans: { key: string; value: MemberBan };
  radioNames: { key: [receiver: string, scope: string]; value: string };
}

export type HostDatabase = IDBPDatabase<HostDb>;

/** The host's local members, invites, bans, custom roles, radio name lists and audit log. */
export const openHostDb = (name = 'dsdweb-remote-host'): Promise<HostDatabase> => openDB<HostDb>(name, 5, {
  upgrade(db, oldVersion) {
    if (oldVersion < 1) {
      db.createObjectStore('members', { keyPath: 'clientKey' });
      db.createObjectStore('invites', { keyPath: 'id' });
      db.createObjectStore('audit', { keyPath: 'id', autoIncrement: true });
    }
    if (oldVersion < 2) db.createObjectStore('roles', { keyPath: 'id' });
    if (oldVersion < 3) db.createObjectStore('bans', { keyPath: 'id' });
    if (oldVersion < 4) db.createObjectStore('radioNames');
    if (oldVersion < 5) db.createObjectStore('mailboxRevokes');
  },
});
