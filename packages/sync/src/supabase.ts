// SPDX-License-Identifier: GPL-3.0-or-later
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { parseSyncRow, syncOwnerSchema, type SyncRow, type SyncTable } from '@dsdweb/shared';
import type { SyncRemote } from './store';

export function createSyncClient(env: { VITE_SUPABASE_URL?: string; VITE_SUPABASE_ANON_KEY?: string }) {
  const { VITE_SUPABASE_URL: url, VITE_SUPABASE_ANON_KEY: key } = env;
  return url && key ? createClient(url, key) : undefined;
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
    async push<T extends SyncTable>(table: T, row: SyncRow<T>) {
      const { data, error } = await client.rpc('apply_sync_row', {
        sync_owner: ownerId, sync_table: table, sync_row: parseSyncRow(table, row),
      });
      if (error) throw error;
      return parseSyncRow(table, data);
    },
  };
}
