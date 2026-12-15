// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';
import { parseSyncRow, syncOwnerSchema, syncTables, type SyncData, type SyncRow, type SyncTable } from '@dsdweb/shared';

type Scope = string;
type RowKey = [scope: Scope, table: SyncTable, id: string];
type Entry = { key: RowKey; scope: Scope; table: SyncTable; row: SyncRow; pending: 0 | 1 };
interface SyncDb extends DBSchema {
  rows: { key: RowKey; value: Entry; indexes: { scope: string; table: [Scope, SyncTable]; outbox: [Scope, number] } };
}

export interface SyncRemote {
  readonly ownerId: string;
  pull<T extends SyncTable>(table: T): AsyncIterable<SyncRow<T>>;
  /** Compare and write atomically; return the row that won on the server. */
  push<T extends SyncTable>(table: T, row: SyncRow<T>): Promise<SyncRow<T>>;
}

export async function openSyncStore(database = 'dsdweb-sync', clock = Date.now) {
  const db = await openDB<SyncDb>(database, 1, { upgrade(db) {
    const rows = db.createObjectStore('rows', { keyPath: 'key' });
    rows.createIndex('scope', 'scope');
    rows.createIndex('table', ['scope', 'table']);
    rows.createIndex('outbox', ['scope', 'pending']);
  } });

  const namespace = (scope: Scope) => scope === 'local' ? scope : syncOwnerSchema.parse(scope);
  const version = (old?: SyncRow) => new Date(Math.max(clock(), old ? Date.parse(old.updated_at) + 1 : 0)).toISOString();
  function applyRemote(current: Entry | undefined, key: RowKey, winner: SyncRow): Entry | undefined {
    if (!current || winner.updated_at >= current.row.updated_at) {
      return { key, scope: key[0], table: key[1], row: winner, pending: 0 };
    }
  }

  return {
    close: () => db.close(),
    forScope(scope: Scope = 'local') {
      scope = namespace(scope);
      return {
        async list<T extends SyncTable>(table: T, includeDeleted = false): Promise<SyncRow<T>[]> {
          return (await db.getAllFromIndex('rows', 'table', [scope, table]))
            .filter(({ row }) => includeDeleted || row.deleted_at === null).map(({ row }) => parseSyncRow(table, row));
        },
        async get<T extends SyncTable>(table: T, id: string): Promise<SyncRow<T> | undefined> {
          const entry = await db.get('rows', [scope, table, id]);
          return entry && entry.row.deleted_at === null ? parseSyncRow(table, entry.row) : undefined;
        },
        async put<T extends SyncTable>(table: T, data: SyncData<T>, id = crypto.randomUUID() as string) {
          const clean = parseSyncRow(table, { ...data, id, updated_at: version(), deleted_at: null });
          const tx = db.transaction('rows', 'readwrite');
          const key: RowKey = [scope, table, id];
          const old = await tx.store.get(key);
          const row = { ...clean, updated_at: version(old?.row) };
          await tx.store.put({ key, scope, table, row, pending: 1 });
          await tx.done;
          return row;
        },
        async remove(table: SyncTable, id: string) {
          const tx = db.transaction('rows', 'readwrite');
          const old = await tx.store.get([scope, table, id]);
          if (old && old.row.deleted_at === null) {
            const now = version(old.row);
            await tx.store.put({ ...old, row: { ...old.row, updated_at: now, deleted_at: now }, pending: 1 });
          }
          await tx.done;
        },
        async pendingCount() { return db.countFromIndex('rows', 'outbox', [scope, 1]); },
      };
    },
    /** Explicitly move this browser's anonymous rows into one account. Never runs on sign-in implicitly. */
    async adoptLocal(ownerId: string, options: { keepLocal?: boolean } = {}) {
      const owner = syncOwnerSchema.parse(ownerId);
      const tx = db.transaction('rows', 'readwrite');
      const local = await tx.store.index('scope').getAll('local');
      for (const entry of local) {
        const [, table, id] = entry.key;
        const key: RowKey = [owner, table, id];
        const existing = await tx.store.get(key);
        if (!existing || entry.row.updated_at > existing.row.updated_at) {
          await tx.store.put({ ...entry, key, scope: owner, pending: 1 });
        }
        if (!options.keepLocal) await tx.store.delete(entry.key);
      }
      await tx.done;
    },
    async sync(remote: SyncRemote) {
      const owner = syncOwnerSchema.parse(remote.ownerId);
      let uploaded = 0;
      let downloaded = 0;
      const outbox = await db.getAllFromIndex('rows', 'outbox', [owner, 1]);
      for (const { key, row } of outbox) {
        const [, table, id] = key;
        const winner = parseSyncRow(table, await remote.push(table, parseSyncRow(table, row)));
        if (winner.id !== id || winner.updated_at < row.updated_at) throw new Error('Remote returned an invalid sync winner');
        const tx = db.transaction('rows', 'readwrite');
        const next = applyRemote(await tx.store.get(key), key, winner);
        if (next) await tx.store.put(next);
        await tx.done;
        uploaded++;
      }
      for (const table of syncTables) {
        for await (const candidate of remote.pull(table)) {
          const winner = parseSyncRow(table, candidate);
          const key: RowKey = [owner, table, winner.id];
          const tx = db.transaction('rows', 'readwrite');
          const next = applyRemote(await tx.store.get(key), key, winner);
          if (next) { await tx.store.put(next); downloaded++; }
          await tx.done;
        }
      }
      return { uploaded, downloaded };
    },
  };
}
