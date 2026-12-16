// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

export const permissions = [
  'live.view', 'live.spectrum', 'live.encryption',
  'audio.listen', 'audio.talkgroups', 'audio.decrypted', 'audio.record',
  'history.events', 'history.recordings',
  'control.tune', 'control.trunking', 'control.lists', 'control.session',
  'members.manage',
] as const;
export type Permission = (typeof permissions)[number];

const talkgroup = z.number().int().min(0).max(0xffffff);
export const maxDelaySeconds = 120;
export const defaultReceiverId = 'main';
export const receiverIdPattern = /^[a-z][a-z0-9_-]{0,31}$/;

/** A role as the host stores it. Parsing is strict: an unknown permission name makes the whole role invalid. */
export const roleSchema = z.strictObject({
  name: z.string().min(1).max(64),
  permissions: z.array(z.enum(permissions)).max(permissions.length),
  /** Talkgroups the role may see and hear. With `audio.talkgroups` and no list, nothing is allowed. */
  talkgroups: z.array(talkgroup).max(1024).optional(),
  /** Talkgroups whose audio this role never hears, on top of any limit. They stay visible in live data. */
  mutedTalkgroups: z.array(talkgroup).max(1024).optional(),
  /** Seconds of listener delay, applied by the audio mixer. */
  delaySeconds: z.number().min(0).max(maxDelaySeconds).optional(),
  /** Optional allowlist for a role with `control.session`. Absent means all receivers. */
  receivers: z.array(z.string().regex(receiverIdPattern)).max(16).optional(),
});
export type Role = z.infer<typeof roleSchema>;

export const parseRole = (value: unknown): Role => roleSchema.parse(value);

// `audio.talkgroups` is a limit, not a grant: with no list it allows nothing, so Owner must not carry it.
// Owner is every other permission, so it picks up `live.encryption` (encryption metadata) without a list of its own.
const allExceptDecrypted = permissions.filter((permission) => permission !== 'audio.decrypted' && permission !== 'audio.talkgroups');

export type BuiltinRoleId = 'owner' | 'operator' | 'listener' | 'monitor' | 'feed';

/**
 * `audio.decrypted` is in no built-in role, Owner included; an owner grants it through a custom role.
 * Feed has no talkgroups until the owner lists some.
 */
export const builtinRoles: Readonly<Record<BuiltinRoleId, Readonly<Role>>> = {
  owner: { name: 'Owner', permissions: allExceptDecrypted },
  operator: {
    name: 'Operator',
    permissions: ['live.view', 'live.spectrum', 'live.encryption', 'audio.listen', 'history.events', 'history.recordings', 'control.tune', 'control.trunking'],
  },
  listener: { name: 'Listener', permissions: ['live.view', 'audio.listen'] },
  monitor: { name: 'Monitor', permissions: ['live.view', 'live.spectrum'] },
  feed: { name: 'Feed', permissions: ['audio.listen', 'audio.talkgroups'], talkgroups: [] },
};

export const hasPermission = (role: Role, permission: Permission) => role.permissions.includes(permission);

/** The talkgroups a role is limited to, or undefined when unlimited. `audio.talkgroups` without a list limits to nothing. */
export function talkgroupLimit(role: Role): ReadonlySet<number> | undefined {
  if (role.talkgroups) return new Set(role.talkgroups);
  return hasPermission(role, 'audio.talkgroups') ? new Set() : undefined;
}

export function talkgroupAllowed(role: Role, talkgroup: number): boolean {
  const limit = talkgroupLimit(role);
  return !limit || limit.has(talkgroup);
}

/**
 * Every role starts on the default receiver. Switching to another needs `control.session` and, if present, its id in the role's list.
 */
export function mayChooseReceiver(role: Role, id: string, defaultId: string): boolean {
  if (id === defaultId) return true;
  return hasPermission(role, 'control.session') && (role.receivers?.includes(id) ?? true);
}

/** Whether audio of a call may leave the host for this role. */
export function canReceiveAudio(role: Role, call: { tg_id: number; enc?: boolean | null }): boolean {
  if (!hasPermission(role, 'audio.listen') || !talkgroupAllowed(role, call.tg_id)) return false;
  return !call.enc || hasPermission(role, 'audio.decrypted');
}
