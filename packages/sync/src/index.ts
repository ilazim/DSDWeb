// SPDX-License-Identifier: GPL-3.0-or-later
export { openSyncStore, type SyncRemote } from './store';
export { createSyncClient, createSupabaseRemote, createSupabaseAccount, describeMailError } from './supabase';
export type { AccountAdapter, AccountSession } from './account';
export {
  createRemoteDirectory, newInviteToken,
  type RemoteDirectory, type RemoteServerRow, type RemoteMemberRow, type RemoteInviteRow, type RemoteJoined, type InviteOptions,
} from './remote-directory';
export { createSyncScheduler, browserEnv, type SchedulerEnv, type SyncState } from './scheduler';
