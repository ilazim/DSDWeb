// SPDX-License-Identifier: GPL-3.0-or-later
import type { SupabaseClient } from '@supabase/supabase-js';

export interface RemoteServerRow { id: string; name: string; host_key: string; owner_id?: string }
export interface RemoteMemberRow { user_id: string; role_id: string; device_keys: string[]; joined_at: string; expires_at: string | null }
export interface RemoteInviteRow { id: string; role_id: string; expires_at: string; max_uses: number; use_count: number; guest: boolean; guest_seconds: number | null }
export interface RemoteJoined { server_id: string; name: string; host_key: string; role_id: string; expires_at: string | null }
export interface InviteOptions { role: string; hours: number; uses: number; guestMinutes?: number }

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

/** Tables and functions of the internet-mode membership schema (see supabase/migrations). Row-level security does the scoping. */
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
      const { token, hash } = await newInviteToken();
      check(await client.from('remote_invites').insert({
        server_id: serverId, role_id: options.role, token_hash: hash,
        expires_at: new Date(Date.now() + options.hours * 3600_000).toISOString(), max_uses: options.uses,
        guest: options.guestMinutes !== undefined, guest_seconds: options.guestMinutes === undefined ? null : options.guestMinutes * 60,
      }));
      return token;
    },
    async invites(serverId: string): Promise<RemoteInviteRow[]> {
      return check(await client.from('remote_invites').select('id, role_id, expires_at, max_uses, use_count, guest, guest_seconds')
        .eq('server_id', serverId).order('created_at', { ascending: false }).limit(50)) ?? [];
    },
    async deleteInvite(id: string): Promise<void> { check(await client.from('remote_invites').delete().eq('id', id)); },
    async members(serverId: string): Promise<RemoteMemberRow[]> {
      return check(await client.from('remote_members').select('user_id, role_id, device_keys, joined_at, expires_at')
        .eq('server_id', serverId).order('joined_at')) ?? [];
    },
    /** The role of the member that holds this device key, if the membership is in force. */
    async memberByDevice(serverId: string, deviceKey: string): Promise<{ role: string } | undefined> {
      const rows = check(await client.from('remote_members').select('role_id, expires_at').eq('server_id', serverId).contains('device_keys', [deviceKey]).limit(1));
      const row = rows?.[0];
      return row && (!row.expires_at || Date.parse(row.expires_at) > Date.now()) ? { role: row.role_id } : undefined;
    },
    /** Revocation: deleting the row ends the membership. */
    async removeMember(serverId: string, userId: string): Promise<void> {
      check(await client.from('remote_members').delete().eq('server_id', serverId).eq('user_id', userId));
    },
    async redeem(token: string, deviceKey: string): Promise<RemoteJoined> {
      return check(await client.rpc('remote_redeem_invite', { invite_token: token, device_key: deviceKey })) as RemoteJoined;
    },
    async registerDevice(serverId: string, deviceKey: string): Promise<void> {
      check(await client.rpc('remote_register_device', { server: serverId, device_key: deviceKey }));
    },
  };
}

export type RemoteDirectory = ReturnType<typeof createRemoteDirectory>;
