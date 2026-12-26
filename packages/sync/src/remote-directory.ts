// SPDX-License-Identifier: GPL-3.0-or-later
import type { SupabaseClient } from '@supabase/supabase-js';

export interface RemoteServerRow { id: string; name: string; host_key: string; owner_id?: string }
export interface RemoteMemberRow { user_id: string; role_id: string; joined_at: string; expires_at: string | null }
export interface RemoteDeviceRow { user_id: string; device_key: string; proof: string | null; claim: string | null }
export interface RemoteRoleRow { id: string; name: string; permissions: string[]; talkgroups: number[] | null; muted_talkgroups: number[] | null; delay_seconds: number | null; receivers?: string[] | null }
export interface RemoteRoleInput { id: string; name: string; permissions: string[]; talkgroups?: number[]; mutedTalkgroups?: number[]; delaySeconds?: number; receivers?: string[] }
export interface RemoteInviteRow {
  id: string; role_id: string; expires_at: string | null; max_uses: number; use_count: number; guest: boolean; guest_seconds: number | null;
  invite_name?: string | null; host_comment?: string | null;
}
export interface RemoteJoined { server_id: string; name: string; host_key: string; role_id: string; expires_at: string | null }
export interface RemoteInviteGrantRow {
  id: string; device_key: string; role_id: string; expires_at: string | null;
  invite_id?: string; invite_name?: string | null;
}
export interface RemoteInviteOffer { request_id: string; grant_id: string; device_key: string; description: string }
export interface RemoteInviteClaim { id: string; device_key: string; invite_digest: string; credential_digest: string; proof: string }
export interface RemoteRelayCredentials { urls: [string, string]; username: string; credential: string }
export interface InviteOptions {
  role: string;
  /** Null explicitly selects No expiry for an invite-only key. */
  hours: number | null;
  uses: number;
  guestMinutes?: number;
  inviteOnly?: boolean;
  inviteName?: string;
  hostComment?: string;
}
/** What the host needs to decide who may connect: members, their devices with proofs, and the roles. */
export interface RemoteDirectoryRows { serverId: string; members: RemoteMemberRow[]; devices: RemoteDeviceRow[]; roles: RemoteRoleRow[] }
export interface RemoteHostState extends RemoteDirectoryRows { invites: RemoteInviteRow[]; grants: RemoteInviteGrantRow[] }

const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** The token is 16 random bytes; only its SHA-256 goes to the database, in PostgREST's bytea text form. */
export async function newInviteToken(): Promise<{ token: string; hash: string }> {
  const token = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return { token, hash: `\\x${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}` };
}

const check = <T>(result: { data: T | null; error: { message: string } | null }): T => {
  if (result.error) throw new Error(result.error.message);
  return result.data as T;
};

/** Legacy account receivers and memberships, scoped by row-level security. */
export function createRemoteDirectory(client: SupabaseClient) {
  return {
    async ownedServer(userId: string, hostKey: string): Promise<RemoteServerRow | undefined> {
      const rows = check(await client.from('remote_servers').select('id, name, host_key').eq('owner_id', userId).eq('host_key', hostKey).limit(1));
      return rows?.[0];
    },
    /** Servers the caller has joined as a member (their own are left out). Row-level security shows only the public row. */
    async joinedServers(userId: string): Promise<RemoteServerRow[]> {
      return check(await client.from('remote_servers').select('id, name, host_key, owner_id').neq('owner_id', userId).order('name').limit(50)) ?? [];
    },
    async registerServer(name: string, hostKey: string): Promise<RemoteServerRow> {
      return check(await client.from('remote_servers').insert({ name, host_key: hostKey }).select('id, name, host_key').single());
    },
    async createInvite(serverId: string, options: InviteOptions): Promise<string> {
      if (!options.inviteOnly && options.hours === null) throw new Error('Account invites require an expiry.');
      const { token, hash } = await newInviteToken();
      check(await client.from('remote_invites').insert({
        server_id: serverId, role_id: options.role, token_hash: hash,
        expires_at: options.hours === null ? null : new Date(Date.now() + options.hours * 3600_000).toISOString(), max_uses: options.uses,
        guest: options.guestMinutes !== undefined, guest_seconds: options.guestMinutes === undefined ? null : options.guestMinutes * 60,
        ...(options.inviteOnly ? { invite_only: true, bound_access: true,
          invite_name: options.inviteName?.trim() || null, host_comment: options.hostComment?.trim() || null } : {}),
      }));
      return token;
    },
    async invites(serverId: string): Promise<RemoteInviteRow[]> {
      return check(await client.from('remote_invites').select('id, role_id, expires_at, max_uses, use_count, guest, guest_seconds, invite_name, host_comment')
        .eq('server_id', serverId).order('created_at', { ascending: false }).limit(50)) ?? [];
    },
    async deleteInvite(id: string): Promise<void> { check(await client.from('remote_invites').delete().eq('id', id)); },
    async inviteGrants(serverId: string): Promise<RemoteInviteGrantRow[]> {
      const grants = check(await client.from('remote_invite_grants').select('id, invite_id, device_key, role_id, expires_at, invite:remote_invites(invite_name)')
        .eq('server_id', serverId).is('revoked_at', null).or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
        .order('joined_at').limit(50).returns<(RemoteInviteGrantRow & { invite: { invite_name: string | null } | null })[]>()) ?? [];
      return grants.map(({ invite, ...grant }) => ({ ...grant, invite_name: invite?.invite_name ?? null }));
    },
    async revokeInviteDevice(serverId: string, grantId: string): Promise<void> {
      check(await client.rpc('remote_revoke_invite_device', { receiver: serverId, grant_id: grantId }));
    },
    async takeInviteOffers(serverId: string): Promise<RemoteInviteOffer[]> {
      return check(await client.rpc('remote_take_invite_offers', { receiver: serverId }));
    },
    async inviteClaims(serverId: string): Promise<RemoteInviteClaim[]> {
      return check(await client.rpc('remote_account_invite_claims', { receiver: serverId }));
    },
    async finishInviteClaim(serverId: string, id: string, accepted: boolean): Promise<void> {
      check(await client.rpc('remote_account_finish_invite_claim', { receiver: serverId, claim_id: id, accepted }));
    },
    async sendInviteAnswer(serverId: string, requestId: string, description: string): Promise<void> {
      check(await client.rpc('remote_send_invite_answer', { receiver: serverId, request_id: requestId, description }));
    },
    async members(serverId: string): Promise<RemoteMemberRow[]> {
      return check(await client.from('remote_members').select('user_id, role_id, joined_at, expires_at')
        .eq('server_id', serverId).order('joined_at')) ?? [];
    },
    async devices(serverId: string): Promise<RemoteDeviceRow[]> {
      return check(await client.from('remote_devices').select('user_id, device_key, proof, claim').eq('server_id', serverId).limit(1000)) ?? [];
    },
    async roles(serverId: string): Promise<RemoteRoleRow[]> {
      return check(await client.from('remote_roles').select('*').eq('server_id', serverId).order('id')) ?? [];
    },
    /** Everything the host needs in one go, read with the owner's session. */
    async rows(serverId: string): Promise<RemoteDirectoryRows> {
      const [members, devices, roles] = await Promise.all([this.members(serverId), this.devices(serverId), this.roles(serverId)]);
      return { serverId, members, devices, roles };
    },
    /** Creates or replaces a custom role. The database refuses the built-in ids and more than 25 roles. */
    async saveRole(serverId: string, role: RemoteRoleInput): Promise<void> {
      const row = {
        server_id: serverId, id: role.id, name: role.name, permissions: role.permissions,
        talkgroups: role.talkgroups ?? null, muted_talkgroups: role.mutedTalkgroups ?? null, delay_seconds: role.delaySeconds ?? null,
      };
      const table = client.from('remote_roles');
      const result = await table.upsert({ ...row, receivers: role.receivers ?? null }, { onConflict: 'server_id,id' });
      // Keep previous deployments usable for roles without a receiver list while the new column rolls out.
      if (result.error?.code === 'PGRST204' && role.receivers === undefined) {
        check(await table.upsert(row, { onConflict: 'server_id,id' }));
      } else check(result);
    },
    async deleteRole(serverId: string, id: string): Promise<void> {
      check(await client.from('remote_roles').delete().eq('server_id', serverId).eq('id', id));
    },
    async setMemberRole(serverId: string, userId: string, roleId: string): Promise<void> {
      check(await client.from('remote_members').update({ role_id: roleId }).eq('server_id', serverId).eq('user_id', userId));
    },    /** Revocation: deleting the row ends the membership. */
    async removeMember(serverId: string, userId: string): Promise<void> {
      check(await client.from('remote_members').delete().eq('server_id', serverId).eq('user_id', userId));
    },
    /** proof is the device's signature over the hash of the token and the account (see packages/remote device-claim.ts). */
    async redeem(token: string, deviceKey: string, proof: string): Promise<RemoteJoined> {
      return check(await client.rpc('remote_redeem_invite', { invite_token: token, device_key: deviceKey, device_proof: proof })) as RemoteJoined;
    },
    async registerDevice(serverId: string, deviceKey: string, proof: string): Promise<void> {
      check(await client.rpc('remote_register_device', { server: serverId, device_key: deviceKey, device_proof: proof }));
    },
  };
}

export type RemoteDirectory = ReturnType<typeof createRemoteDirectory>;

/** Anonymous transport with a separate credential for host management. The credential is never returned by an RPC. */
export function createDeviceHost(client: SupabaseClient, credential: string, hostKey: string) {
  const owner = { owner_credential: credential, public_key: hostKey };
  return {
    async receiver(): Promise<RemoteServerRow | undefined> {
      return check(await client.rpc('remote_host_receiver', owner)) ?? undefined;
    },
    async register(name: string): Promise<RemoteServerRow> {
      return check(await client.rpc('remote_host_register', { ...owner, receiver_name: name }));
    },
    async remove(receiver: string): Promise<boolean> {
      return check(await client.rpc('remote_host_remove', { receiver, owner_credential: credential }));
    },
    forReceiver(receiver: string) {
      const scope = { receiver, owner_credential: credential };
      return {
        async state(): Promise<RemoteHostState> { return check(await client.rpc('remote_host_state', scope)); },
        async createInvite(options: InviteOptions): Promise<string> {
          const { token, hash } = await newInviteToken();
          check(await client.rpc('remote_host_create_invite_with_policy', {
            ...scope, role_id: options.role, invite_hash: hash, valid_hours: options.hours, allowed_uses: options.uses,
            guest_seconds: options.guestMinutes === undefined ? null : options.guestMinutes * 60,
            invite_name: options.inviteName?.trim() || null, host_comment: options.hostComment?.trim() || null,
          }));
          return token;
        },
        async deleteInvite(invite: string): Promise<void> {
          check(await client.rpc('remote_host_delete_invite', { ...scope, invite }));
        },
        async revokeInviteDevice(id: string): Promise<void> {
          check(await client.rpc('remote_host_revoke_device', { ...scope, grant_id: id }));
        },
        async takeInviteOffers(): Promise<RemoteInviteOffer[]> { return check(await client.rpc('remote_host_take_offers', scope)); },
        async inviteClaims(): Promise<RemoteInviteClaim[]> {
          return check(await client.rpc('remote_host_invite_claims', scope));
        },
        async finishInviteClaim(id: string, accepted: boolean): Promise<void> {
          check(await client.rpc('remote_host_finish_invite_claim', { ...scope, claim_id: id, accepted }));
        },
        async sendInviteAnswer(id: string, description: string): Promise<void> {
          check(await client.rpc('remote_host_send_answer', { ...scope, request_id: id, description }));
        },
        async relayCredentials(grantId: string, signal: AbortSignal): Promise<RemoteRelayCredentials | null> {
          return check(await client.rpc('remote_host_relay_credentials', { ...scope, grant_id: grantId }).abortSignal(signal));
        },
        async saveRole(role: RemoteRoleInput): Promise<void> {
          check(await client.rpc('remote_host_save_role', { ...scope, role: {
            id: role.id, name: role.name, permissions: role.permissions, talkgroups: role.talkgroups,
            muted_talkgroups: role.mutedTalkgroups, delay_seconds: role.delaySeconds, receivers: role.receivers,
          } }));
        },
        async deleteRole(role: string): Promise<void> { check(await client.rpc('remote_host_delete_role', { ...scope, role })); },
        async setMemberRole(member: string, role: string | null): Promise<void> {
          check(await client.rpc('remote_host_set_member', { ...scope, member, role }));
        },
      };
    },
  };
}

export type DeviceHost = ReturnType<typeof createDeviceHost>;

export async function enableLocalHost(client: SupabaseClient, receiver: string, hostKey: string, credential: string): Promise<RemoteServerRow> {
  return check(await client.rpc('remote_host_enable_local', { receiver, public_key: hostKey, owner_credential: credential }));
}

export class InviteMailboxError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function checkMailbox<T>(result: { data: T | null; status: number; error: { code: string; message: string } | null }): T {
  if (result.error) throw new InviteMailboxError(result.status, result.error.code, result.error.message);
  return result.data as T;
}

/** A separate client sends the publishable key only, even when this browser also has a signed-in account. */
export function createInviteAccess(client: SupabaseClient) {
  return {
    async claim(token: string, hostKey: string, deviceKey: string, credential: string, proof: string): Promise<RemoteJoined> {
      const signal = AbortSignal.timeout(35_000);
      const scope = { invite_token: token, expected_host_key: hostKey, client_key: deviceKey, credential };
      const start = checkMailbox<RemoteJoined | null>(await client.rpc('remote_claim_invite', { ...scope, device_proof: proof }).abortSignal(signal));
      if (start) return start;
      while (!signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (signal.aborted) break;
        const status = await client.rpc('remote_invite_claim_status', scope).abortSignal(signal);
        if (signal.aborted) break;
        const result = checkMailbox<RemoteJoined | null>(status);
        if (result) return result;
      }
      throw new Error('The receiver did not accept the invite in time. Keep sharing on and try again.');
    },
    async sendOffer(credential: string, requestId: string, description: string, signal?: AbortSignal): Promise<void> {
      const request = client.rpc('remote_send_invite_offer', { credential, request_id: requestId, description });
      checkMailbox(await (signal ? request.abortSignal(signal) : request));
    },
    async takeAnswer(credential: string, requestId: string, signal?: AbortSignal): Promise<string | null> {
      const request = client.rpc('remote_take_invite_answer', { credential, request_id: requestId });
      return checkMailbox(await (signal ? request.abortSignal(signal) : request));
    },
    async presence(credential: string, signal?: AbortSignal): Promise<boolean | null> {
      const request = client.rpc('remote_invite_presence', { credential });
      return checkMailbox(await (signal ? request.abortSignal(signal) : request));
    },
    async relayCredentials(receiver: string, credential: string, signal: AbortSignal): Promise<RemoteRelayCredentials | null> {
      return check(await client.rpc('remote_invite_relay_credentials', { receiver, credential }).abortSignal(signal));
    },
  };
}
