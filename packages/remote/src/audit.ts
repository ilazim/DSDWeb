// SPDX-License-Identifier: GPL-3.0-or-later
import type { AuditRecord, HostDatabase } from './host-db';

const cut = (text: string | undefined, max: number) => text === undefined ? undefined : text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

/** The host's audit log: control actions, connections, denials and membership changes. It stays on the host and can be exported. */
export class AuditLog {
  readonly #listeners: (() => void)[] = [];

  constructor(private readonly db: HostDatabase, private readonly options: { max?: number; now?: () => number } = {}) {}

  onChange(listener: () => void): () => void {
    this.#listeners.push(listener);
    return () => { const at = this.#listeners.indexOf(listener); if (at >= 0) this.#listeners.splice(at, 1); };
  }

  async add(entry: Omit<AuditRecord, 'id' | 'at'>): Promise<void> {
    const record: AuditRecord = {
      at: (this.options.now ?? Date.now)(), type: cut(entry.type, 32)!,
      ...(entry.clientKey ? { clientKey: cut(entry.clientKey, 87) } : {}),
      ...(entry.name ? { name: cut(entry.name, 64) } : {}),
      ...(entry.command ? { command: cut(entry.command, 64) } : {}),
      ...(entry.reason ? { reason: cut(entry.reason, 200) } : {}),
      ...(entry.detail ? { detail: cut(entry.detail, 200) } : {}),
    };
    const tx = this.db.transaction('audit', 'readwrite');
    await tx.store.add(record);
    const max = this.options.max ?? 2000;
    let excess = (await tx.store.count()) - max;
    if (excess > 0) {
      for (let cursor = await tx.store.openCursor(); cursor && excess > 0; cursor = await cursor.continue(), excess--) await cursor.delete();
    }
    await tx.done;
    this.#listeners.forEach((listener) => listener());
  }

  /** Newest first. */
  async recent(limit = 200): Promise<AuditRecord[]> {
    const rows: AuditRecord[] = [];
    const tx = this.db.transaction('audit');
    for (let cursor = await tx.store.openCursor(undefined, 'prev'); cursor && rows.length < limit; cursor = await cursor.continue()) rows.push(cursor.value);
    await tx.done;
    return rows;
  }

  async exportJson(): Promise<string> {
    return JSON.stringify((await this.db.getAll('audit')).map(({ id: _id, ...row }) => row), null, 2);
  }

  async clear(): Promise<void> {
    await this.db.clear('audit');
    this.#listeners.forEach((listener) => listener());
  }
}
