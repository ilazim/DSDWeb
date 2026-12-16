// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import type { HostDatabase, MemberRecord, RoleRecord } from './host-db';
import { builtinRoles, maxDelaySeconds, permissions, receiverIdPattern, type BuiltinRoleId, type Role } from './permissions';

export const roleIdPattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const maxCustomRoles = 20;
const noControl = /^[^\u0000-\u001f\u007f]*$/;
const unique = (items: readonly unknown[]) => new Set(items).size === items.length;

export const isBuiltinRoleId = (id: string): id is BuiltinRoleId => Object.hasOwn(builtinRoles, id);

/**
 * A role the owner defines. Strict: unknown fields, unknown permissions, duplicates and out-of-range values make the whole role invalid.
 * `audio.decrypted` is accepted only because the owner ticked it; nothing adds it.
 */
export const customRoleSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(noControl),
  permissions: z.array(z.enum(permissions)).max(permissions.length).refine(unique, 'duplicate permission'),
  talkgroups: z.array(z.number().int().min(0).max(0xffffff)).max(1024).refine(unique, 'duplicate talkgroup').optional(),
  mutedTalkgroups: z.array(z.number().int().min(0).max(0xffffff)).max(1024).refine(unique, 'duplicate talkgroup').optional(),
  delaySeconds: z.number().int().min(0).max(maxDelaySeconds).optional(),
  /** Receivers (besides the default one) the role may choose. */
  receivers: z.array(z.string().regex(receiverIdPattern)).max(16).refine(unique, 'duplicate receiver').optional(),
});
export type CustomRole = z.infer<typeof customRoleSchema>;

export function parseRoleId(id: unknown): string {
  if (typeof id !== 'string' || !roleIdPattern.test(id)) throw new TypeError('Invalid role id.');
  return id;
}

/** Validates a custom role and its id. Built-in ids are reserved. */
export function parseCustomRole(id: unknown, value: unknown): CustomRole {
  const roleId = parseRoleId(id);
  if (isBuiltinRoleId(roleId)) throw new TypeError('That id belongs to a built-in role.');
  const parsed = customRoleSchema.safeParse(value);
  if (!parsed.success) throw new TypeError('Invalid role.');
  const role = { ...parsed.data, name: parsed.data.name.trim() };
  if (!role.name) throw new TypeError('Invalid role.');
  return role;
}

/** A role from an account row (`remote_roles`): nulls mean absent. Returns undefined when it does not validate. */
export function roleFromRow(row: { id: string; name: string; permissions: string[]; talkgroups?: number[] | null; muted_talkgroups?: number[] | null; delay_seconds?: number | null; receivers?: string[] | null }): CustomRole | undefined {
  try {
    return parseCustomRole(row.id, {
      name: row.name, permissions: row.permissions,
      ...(row.talkgroups ? { talkgroups: row.talkgroups } : {}),
      ...(row.muted_talkgroups?.length ? { mutedTalkgroups: row.muted_talkgroups } : {}),
      ...(row.delay_seconds ? { delaySeconds: row.delay_seconds } : {}),
      ...(row.receivers ? { receivers: row.receivers } : {}),
    });
  } catch { return undefined; }
}

const toRecord = (id: string, role: CustomRole): RoleRecord => ({ id, ...role });
const fromRecord = (record: unknown): { id: string; role: CustomRole } | undefined => {
  if (typeof record !== 'object' || record === null) return undefined;
  const { id, ...rest } = record as { id?: unknown };
  try { return { id: parseRoleId(id), role: parseCustomRole(id, rest) }; } catch { return undefined; }
};

/** The owner's custom roles for LAN mode, in the host's IndexedDB. A stored role that no longer validates is ignored, so it grants nothing. */
export class RolesStore {
  constructor(private readonly db: HostDatabase) {}

  async list(): Promise<{ id: string; role: CustomRole }[]> {
    const rows = (await this.db.getAll('roles')).map(fromRecord).filter((row) => row !== undefined);
    return rows.sort((a, b) => a.role.name.localeCompare(b.role.name));
  }

  async get(id: string): Promise<CustomRole | undefined> {
    if (!roleIdPattern.test(id)) return undefined;
    const record = await this.db.get('roles', id);
    return record ? fromRecord(record)?.role : undefined;
  }

  async put(id: string, value: unknown): Promise<CustomRole> {
    const role = parseCustomRole(id, value);
    const tx = this.db.transaction('roles', 'readwrite');
    const full = !(await tx.store.get(id)) && (await tx.store.count()) >= maxCustomRoles;
    if (!full) await tx.store.put(toRecord(id, role));
    await tx.done;
    if (full) throw new RangeError('Too many custom roles.');
    return role;
  }

  /** Refuses while a member or an open invite uses the role, so nobody is left with a role that is gone. */
  async remove(id: string): Promise<boolean> {
    if (!roleIdPattern.test(id)) return false;
    const [members, invites] = await Promise.all([this.db.getAll('members'), this.db.getAll('invites')]);
    if (members.some((member) => member.role === id && member.source !== 'internet') || invites.some((invite) => invite.role === id)) {
      throw new Error('The role is still used by a member or an invite.');
    }
    const existing = await this.db.get('roles', id);
    if (existing) await this.db.delete('roles', id);
    return Boolean(existing);
  }

  /** A built-in role or a stored custom one; undefined for anything else (deny by default). */
  async resolve(id: string): Promise<Role | undefined> {
    return isBuiltinRoleId(id) ? builtinRoles[id] : this.get(id);
  }
}

/** The role that applies to a member: built-ins from code, custom ones from the store (LAN) or the snapshot taken from the account (internet). */
export async function resolveMemberRole(member: MemberRecord, roles: RolesStore): Promise<Role | undefined> {
  if (isBuiltinRoleId(member.role)) return builtinRoles[member.role];
  if (member.source === 'internet') {
    const parsed = customRoleSchema.safeParse(member.roleDef);
    return parsed.success ? parsed.data : undefined;
  }
  return roles.get(member.role);
}
