// SPDX-License-Identifier: GPL-3.0-or-later
export { openSyncStore, type SyncRemote } from './store';
export { createSyncClient, createSupabaseRemote, createSupabaseAccount, describeMailError } from './supabase';
export type { AccountAdapter, AccountSession } from './account';
export {
  createRemoteDirectory, createInviteAccess, createDeviceHost, enableLocalHost, InviteMailboxError, newInviteToken,
  type DeviceHost, type RemoteHostState, type RemoteRelayCredentials,
  type RemoteDirectory, type RemoteServerRow, type RemoteMemberRow, type RemoteDeviceRow, type RemoteRoleRow, type RemoteRoleInput, type RemoteDirectoryRows, type RemoteInviteRow, type RemoteJoined, type InviteOptions, type RemoteInviteGrantRow,
} from './remote-directory';
export { openInviteAccessStore, type SavedInviteAccess, type SavedReceiverInvite } from './invite-access-store';
export { hostCredential } from './host-credential-store';
export { createReceiverMailbox, type ReceiverHostMailbox, type ReceiverGuestMailbox } from './receiver-mailbox';
export { createSyncScheduler, browserEnv, type SchedulerEnv, type SyncState } from './scheduler';
