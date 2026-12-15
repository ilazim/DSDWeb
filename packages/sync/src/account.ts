// SPDX-License-Identifier: GPL-3.0-or-later
import type { SyncRemote } from './store';

export interface AccountSession { userId: string; email: string }

/** The hosted-account surface the app depends on. Supabase is one implementation (see supabase.ts). */
export interface AccountAdapter {
  session(): Promise<AccountSession | undefined>;
  onChange(listener: (session: AccountSession | undefined) => void): () => void;
  /** Email a sign-in link. The message also carries a one-time code for `verifyCode`. */
  sendLink(email: string): Promise<void>;
  verifyCode(email: string, code: string): Promise<void>;
  /** Ends this browser's session only. */
  signOut(): Promise<void>;
  /** Permanently delete the signed-in account and its synced rows. Data on this device is untouched. */
  deleteAccount(): Promise<void>;
  remote(userId: string): SyncRemote;
}
