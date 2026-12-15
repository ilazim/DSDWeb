// SPDX-License-Identifier: GPL-3.0-or-later
export { openSyncStore, type SyncRemote } from './store';
export { createSyncClient, createSupabaseRemote, createSupabaseAccount, describeMailError } from './supabase';
export type { AccountAdapter, AccountSession } from './account';
export { createSyncScheduler, browserEnv, type SchedulerEnv, type SyncState } from './scheduler';
