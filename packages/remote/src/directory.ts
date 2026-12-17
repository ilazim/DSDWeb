// SPDX-License-Identifier: GPL-3.0-or-later
import { deviceHolder, type DeviceClaimRow } from './device-claim';
import { isBuiltinRoleId, roleFromRow, type CustomRole } from './roles';

/** One device the account directory lists as a member of the server, after the host has checked everything it can. */
export interface DirectoryEntry {
  clientKey: string;
  userId: string;
  /** A built-in role id or the id of a custom role. */
  role: string;
  /** The validated definition of a custom role, as the host takes it from `remote_roles`. */
  roleDef?: CustomRole;
  /** Membership deadline in ms since the epoch, when finite. */
  expiresAt?: number;
  inviteId?: string;
  inviteName?: string;
}

export interface DirectoryRows {
  serverId: string;
  members: { user_id: string; role_id: string; expires_at: string | null }[];
  devices: { user_id: string; device_key: string; proof: string | null; claim: string | null }[];
  roles: Parameters<typeof roleFromRow>[0][];
  grants?: { id: string; device_key: string; role_id: string; expires_at: string | null; invite_id?: string; invite_name?: string | null }[];
}

const inviteGrantPrefix = 'invite:';
export const inviteGrantId = (grantId: string) => `${inviteGrantPrefix}${grantId}`;
export const grantIdFromDirectory = (userId: string) => userId.startsWith(inviteGrantPrefix) ? userId.slice(inviteGrantPrefix.length) : undefined;

/**
 * Turns the account rows into what the host acts on. A device is listed only if its key proof verifies for exactly one account,
 * that account has a membership in force, and the member's role is a built-in one or a custom role that validates.
 * Anything else is left out, so the host treats the device as not a member.
 */
export async function buildDirectory(rows: DirectoryRows, now = Date.now()): Promise<DirectoryEntry[]> {
  const members = new Map(rows.members.map((member) => [member.user_id, member]));
  const claims: DeviceClaimRow[] = [];
  for (const device of rows.devices) {
    const member = members.get(device.user_id);
    if (!member || !device.proof) continue;
    claims.push({ userId: device.user_id, deviceKey: device.device_key, proof: device.proof, claim: device.claim, roleId: member.role_id, expiresAt: member.expires_at });
  }
  const entries: DirectoryEntry[] = [];
  for (const key of new Set(claims.map((claim) => claim.deviceKey))) {
    const holder = await deviceHolder(rows.serverId, key, claims, now);
    if (!holder) continue;
    entries.push({ clientKey: key, userId: holder.userId, role: holder.roleId,
      ...(holder.expiresAt ? { expiresAt: Date.parse(holder.expiresAt) } : {}) });
  }
  for (const grant of rows.grants ?? []) {
    const expiresAt = grant.expires_at ? Date.parse(grant.expires_at) : undefined;
    if (expiresAt !== undefined && expiresAt <= now) continue;
    // The mailbox requires a signed offer from this exact device and the live handshake challenges it again.
    entries.push({ clientKey: grant.device_key, userId: inviteGrantId(grant.id), role: grant.role_id,
      ...(grant.invite_id ? { inviteId: grant.invite_id } : {}), ...(grant.invite_name ? { inviteName: grant.invite_name } : {}),
      ...(expiresAt === undefined ? {} : { expiresAt }) });
  }
  const keys = new Map<string, number>();
  for (const entry of entries) keys.set(entry.clientKey, (keys.get(entry.clientKey) ?? 0) + 1);
  return entries.flatMap((entry) => {
    if (keys.get(entry.clientKey) !== 1) return [];
    if (!isBuiltinRoleId(entry.role)) {
      const row = rows.roles.find((role) => role.id === entry.role);
      const roleDef = row && roleFromRow(row);
      if (!roleDef) return [];
      return [{ ...entry, roleDef }];
    }
    return [entry];
  });
}
