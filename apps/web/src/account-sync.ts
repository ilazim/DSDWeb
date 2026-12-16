// SPDX-License-Identifier: GPL-3.0-or-later
import { createSupabaseAccount, createSyncClient, openSyncStore, type AccountAdapter, type AccountSession } from '@dsdweb/sync';
import { themes, themeChangedAt, type Theme } from './theme';

export type SyncMode = 'sync' | 'local';
const modeKey = (userId: string) => `dsdweb.account.${userId}`;
const lastKey = (userId: string) => `dsdweb.account.${userId}.last`;
export const settingsId = '00000000-0000-4000-8000-000000000001';

export const loadMode = (userId: string): SyncMode | undefined => {
  try { const value = localStorage.getItem(modeKey(userId)); return value === 'sync' || value === 'local' ? value : undefined; }
  catch { return undefined; }
};
export const saveMode = (userId: string, mode: SyncMode) => { try { localStorage.setItem(modeKey(userId), mode); } catch { /* Storage may be disabled. */ } };
export const loadLastSync = (userId: string) => { try { return Number(localStorage.getItem(lastKey(userId))) || undefined; } catch { return undefined; } };
export const saveLastSync = (userId: string, at: number) => { try { localStorage.setItem(lastKey(userId), String(at)); } catch { /* Storage may be disabled. */ } };

export interface AccountOps {
  /** Copy this browser's local library into the account; local copies stay. */
  adopt(userId: string): Promise<void>;
  run(session: AccountSession, adapter: AccountAdapter, theme: Theme, applyTheme: (theme: Theme, at: number) => void): Promise<void>;
  /** Remove this browser's library rows (anonymous and this account's copy) and the account's local settings. */
  clearLocal(userId: string): Promise<void>;
  /** Forget the per-account preferences kept in localStorage; the stored library is untouched. */
  forget(userId: string): void;
}

export const accountOps: AccountOps = {
  async clearLocal(userId) {
    const store = await openSyncStore();
    try { await store.clearScope(userId); await store.clearScope('local'); } finally { store.close(); }
  },
  forget(userId) {
    try { localStorage.removeItem(modeKey(userId)); localStorage.removeItem(lastKey(userId)); } catch { /* Storage may be disabled. */ }
  },
  async adopt(userId) {
    const store = await openSyncStore();
    try { await store.adoptLocal(userId, { keepLocal: true }); } finally { store.close(); }
  },
  async run(session, adapter, theme, applyTheme) {
    const store = await openSyncStore();
    try {
      const scope = store.forScope(session.userId);
      const row = await scope.get('settings', settingsId);
      const changed = themeChangedAt();
      if (changed && row?.theme !== theme && (!row || changed > Date.parse(row.updated_at))) {
        await scope.put('settings', { theme, volume: row?.volume ?? 1, muted: row?.muted ?? false, polarity_inverted: row?.polarity_inverted ?? false }, settingsId);
      }
      await store.sync(adapter.remote(session.userId));
      const next = await scope.get('settings', settingsId);
      if (next && next.theme !== theme && (themes as readonly string[]).includes(next.theme) && Date.parse(next.updated_at) > changed) {
        applyTheme(next.theme, Date.parse(next.updated_at));
      }
    } finally { store.close(); }
  },
};

const client = import.meta.env.VITE_DSDWEB_ACCOUNTS === 'off' ? undefined : createSyncClient({
  VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY: import.meta.env.VITE_SUPABASE_ANON_KEY,
});
/** Optional account sync and legacy account membership use this separate Auth session. */
export const syncClient = client;
export const defaultAdapter = client && createSupabaseAccount(client, `${location.origin}${location.pathname}`);
