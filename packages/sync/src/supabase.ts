// SPDX-License-Identifier: GPL-3.0-or-later
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import type { AccountAdapter } from './account';
import { parseSyncRow, syncOwnerSchema, type SyncRow, type SyncTable } from '@dsdweb/shared';
import type { SyncRemote } from './store';

export function createSyncClient(env: { VITE_SUPABASE_URL?: string; VITE_SUPABASE_ANON_KEY?: string }, options?: Parameters<typeof createClient>[2]) {
  const { VITE_SUPABASE_URL: url, VITE_SUPABASE_ANON_KEY: key } = env;
  return url && key ? createClient(url, key, options) : undefined;
}

/** Turn a refused or rate-limited sign-in mail request into a message the user can act on. */
export function describeMailError(error: { message?: string; status?: number; code?: string }): string {
  const text = `${error.code ?? ''} ${error.message ?? ''}`.toLowerCase();
  if (error.status === 429 || /rate.?limit|too many|over_email_send_rate_limit|security purposes/.test(text)) {
    return 'Too many sign-in emails were requested. Wait a few minutes before trying again.';
  }
  if (/not authorized|not allowed|email_address_not_authorized|invalid.*email|sending.*(disabled|failed)|smtp|error sending/.test(text)) {
    return 'The sign-in email could not be sent. This service may only email approved addresses until it has its own mail server. Try again later or contact the operator.';
  }
  return error.message || 'The sign-in email could not be sent.';
}

export function createSupabaseAccount(client: SupabaseClient, redirectTo?: string): AccountAdapter {
  const toSession = (session: Session | null | undefined) =>
    session?.user ? { userId: session.user.id, email: session.user.email ?? '' } : undefined;
  return {
    async session() { return toSession((await client.auth.getSession()).data.session); },
    onChange(listener) {
      const { data } = client.auth.onAuthStateChange((_event, session) => listener(toSession(session)));
      return () => data.subscription.unsubscribe();
    },
    async sendLink(email) {
      const { error } = await client.auth.signInWithOtp({ email, options: { emailRedirectTo: redirectTo } });
      if (error) throw new Error(describeMailError(error), { cause: error });
    },
    async verifyCode(email, token) {
      const { error } = await client.auth.verifyOtp({ email, token, type: 'email' });
      if (error) throw error;
    },
    async signOut() {
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error) throw error;
    },
    async deleteAccount() {
      const { error } = await client.rpc('delete_account');
      if (error) throw error;
      await client.auth.signOut({ scope: 'local' }).catch(() => {});
    },
    remote: (userId) => createSupabaseRemote(client, userId),
  };
}

export function createSupabaseRemote(client: SupabaseClient, userId: string): SyncRemote {
  const ownerId = syncOwnerSchema.parse(userId);
  return {
    ownerId,
    async *pull<T extends SyncTable>(table: T) {
      let lastId: string | undefined;
      for (;;) {
        let page = client.from(table).select('*').eq('owner_id', ownerId).order('id').limit(200);
        if (lastId) page = page.gt('id', lastId);
        const { data, error } = await page;
        if (error) throw error;
        if (!data.length) return;
        for (const value of data) {
          const row = parseSyncRow(table, value);
          lastId = row.id;
          yield row;
        }
      }
    },
    async push<T extends SyncTable>(table: T, row: SyncRow<T>, base: string | null) {
      const { data, error } = await client.rpc('apply_sync_row', {
        sync_owner: ownerId, sync_table: table, sync_row: parseSyncRow(table, row), sync_base: base,
      });
      if (error) throw error;
      return data === null ? null : parseSyncRow(table, data);
    },
    async purge() {
      const { data, error } = await client.rpc('purge_sync_tombstones');
      if (error) throw error;
      return typeof data === 'number' ? data : 0;
    },
  };
}
