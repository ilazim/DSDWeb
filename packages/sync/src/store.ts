// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';
import { parseSyncRow, syncOwnerSchema, syncTables, type SyncData, type SyncRow, type SyncTable } from '@dsdweb/shared';

type Scope = string;
type RowKey = [scope: Scope, table: SyncTable, id: string];
/** `base` is the server-assigned version (`updated_at`) of this row when the device last saw it. */
type Entry = { key: RowKey; scope: Scope; table: SyncTable; row: SyncRow; pending: 0 | 1; base?: string };
interface SyncDb extends DBSchema {
  rows: { key: RowKey; value: Entry; indexes: { scope: string; table: [Scope, SyncTable]; outbox: [Scope, number] } };
}

export interface SyncRemote {
  readonly ownerId: string;
  pull<T extends SyncTable>(table: T): AsyncIterable<SyncRow<T>>;
  /**
   * Write atomically if the server still holds version `base` of the row (`null` for a new row).
   * The server assigns the new version, so device clocks never decide a conflict. Returns the row
   * that is on the server afterwards, or `null` when the device had seen the row but the server
   * has purged it.
   */
  push<T extends SyncTable>(table: T, row: SyncRow<T>, base: string | null): Promise<SyncRow<T> | null>;
  /** Remove the account's expired tombstones; resolves to how many rows were deleted. */
  purge?(): Promise<number>;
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
  // Local versions only order edits on this device; the server version is the one that counts.
  // A queued edit is decided by the server when it is uploaded, so a pull never replaces it.
  function applyPulled(current: Entry | undefined, key: RowKey, winner: SyncRow): Entry | undefined {
    if (!current?.pending) return { key, scope: key[0], table: key[1], row: winner, pending: 0, base: winner.updated_at };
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
          await tx.store.put({ key, scope, table, row, pending: 1, base: old?.base });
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
          await tx.store.put({ ...entry, key, scope: owner, pending: 1, base: existing?.base });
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
      for (const { key, row, base } of outbox) {
        const [, table, id] = key;
        const pushed = await remote.push(table, parseSyncRow(table, row), base ?? null);
        const winner = pushed && parseSyncRow(table, pushed);
        if (winner && winner.id !== id) throw new Error('Remote returned an invalid sync winner');
        const tx = db.transaction('rows', 'readwrite');
        const current = await tx.store.get(key);
        if (current && !winner) await tx.store.delete(key);
        else if (current && winner) {
          // An edit made during the upload stays pending, on top of the version the server now holds.
          if (current.row.updated_at === row.updated_at) await tx.store.put({ ...current, row: winner, pending: 0, base: winner.updated_at });
          else await tx.store.put({ ...current, base: winner.updated_at });
        }
        await tx.done;
        uploaded++;
      }
      for (const table of syncTables) {
        const seen = new Set<string>();
        for await (const candidate of remote.pull(table)) {
          const winner = parseSyncRow(table, candidate);
          seen.add(winner.id);
          const key: RowKey = [owner, table, winner.id];
          const tx = db.transaction('rows', 'readwrite');
          const current = await tx.store.get(key);
          const next = applyPulled(current, key, winner);
          if (next) { await tx.store.put(next); if (current?.row.updated_at !== winner.updated_at) downloaded++; }
          await tx.done;
        }
        // A completed scan is the whole table: synced rows the server no longer has were purged or
        // deleted with the account. Edits still queued are decided by the server on upload.
        const tx = db.transaction('rows', 'readwrite');
        for (const entry of await tx.store.index('table').getAll([owner, table])) {
          if (!entry.pending && !seen.has(entry.key[2])) await tx.store.delete(entry.key);
        }
        await tx.done;
      }
      const purged = remote.purge ? await remote.purge() : 0;
      return { uploaded, downloaded, purged };
    },
    /** Remove every row stored for a scope. Device keys live in a separate store and are untouched. */
    async clearScope(scope: Scope) {
      const tx = db.transaction('rows', 'readwrite');
      for (const key of await tx.store.index('scope').getAllKeys(namespace(scope))) await tx.store.delete(key);
      await tx.done;
    },
  };
}
