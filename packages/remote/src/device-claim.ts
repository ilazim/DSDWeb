// SPDX-License-Identifier: GPL-3.0-or-later
import { lengthPrefixed } from './encoding';
import { verifySignature, type Identity } from './identity';

/**
 * Proof of possession of a device key. Postgres cannot verify P-256 signatures, so the account database only stores the
 * proof and the host verifies it. A claim row is trusted only if its proof is a valid signature by the key it names, over the
 * account and the invite (or server) it was made for. Nobody can make that signature for a key they do not hold, and it
 * cannot be moved to another account or invite.
 *
 * `invite`: signed over the SHA-256 of the invite token (lowercase hex) and the user id, when joining.
 * `server`: signed over the server id and the user id, when adding another device to a membership.
 */
export type DeviceClaimScope = { kind: 'invite'; tokenHash: string } | { kind: 'server'; serverId: string };

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

export async function inviteTokenHash(token: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

export function deviceClaimStatement(scope: DeviceClaimScope, userId: string, deviceKey: string) {
  return scope.kind === 'invite'
    ? lengthPrefixed('dsdweb-remote/v1/device-claim/invite', [scope.tokenHash, userId.toLowerCase(), deviceKey])
    : lengthPrefixed('dsdweb-remote/v1/device-claim/server', [scope.serverId.toLowerCase(), userId.toLowerCase(), deviceKey]);
}

export const signDeviceClaim = (identity: Identity, scope: DeviceClaimScope, userId: string) =>
  identity.sign(deviceClaimStatement(scope, userId, identity.publicKey));

/** A device row as the account directory returns it, with the membership it belongs to. */
export interface DeviceClaimRow {
  userId: string;
  deviceKey: string;
  proof: string;
  /** Hex SHA-256 of the invite token the proof was made for; absent for a claim made by an existing member. */
  claim?: string | null;
  roleId: string;
  expiresAt?: string | null;
}

/**
 * Who holds `deviceKey` on this server. Only rows whose proof verifies count and only memberships in force. If the key is
 * proven by more than one account, or by none, nobody holds it and the device is refused.
 */
export async function deviceHolder(serverId: string, deviceKey: string, rows: readonly DeviceClaimRow[], now = Date.now()): Promise<DeviceClaimRow | undefined> {
  const holders: DeviceClaimRow[] = [];
  for (const row of rows) {
    if (row.deviceKey !== deviceKey) continue;
    if (row.expiresAt && Date.parse(row.expiresAt) <= now) continue;
    const scope: DeviceClaimScope = row.claim ? { kind: 'invite', tokenHash: row.claim } : { kind: 'server', serverId };
    if (await verifySignature(deviceKey, deviceClaimStatement(scope, row.userId, deviceKey), row.proof)) holders.push(row);
  }
  return holders.length === 1 ? holders[0] : undefined;
}
