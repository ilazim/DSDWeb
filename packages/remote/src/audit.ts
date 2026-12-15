// SPDX-License-Identifier: GPL-3.0-or-later
import type { AuditRecord, HostDatabase } from './host-db';

const cut = (text: string | undefined, max: number) => text === undefined ? undefined : text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

export interface AuditFilter {
  /** Event types to keep; empty or absent keeps all. */
  types?: readonly string[];
  /** A member's device key. */
  clientKey?: string;
  from?: number;
  to?: number;
}

const matches = (row: AuditRecord, filter: AuditFilter) =>
  (!filter.types?.length || filter.types.includes(row.type)) && (!filter.clientKey || row.clientKey === filter.clientKey)
  && (filter.from === undefined || row.at >= filter.from) && (filter.to === undefined || row.at <= filter.to);

const csvColumns = ['time', 'type', 'name', 'clientKey', 'command', 'reason', 'detail'] as const;
function csvCell(value: unknown): string {
  let text = value === undefined || value === null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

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

  /** Newest first, narrowed by event type, member (device key) and time. */
  async query(filter: AuditFilter = {}, limit = 2000): Promise<AuditRecord[]> {
    const rows: AuditRecord[] = [];
    const tx = this.db.transaction('audit');
    for (let cursor = await tx.store.openCursor(undefined, 'prev'); cursor && rows.length < limit; cursor = await cursor.continue()) {
      if (matches(cursor.value, filter)) rows.push(cursor.value);
    }
    await tx.done;
    return rows;
  }

  async exportJson(filter: AuditFilter = {}): Promise<string> {
    return JSON.stringify((await this.query(filter)).reverse().map(({ id: _id, ...row }) => row), null, 2);
  }

  /** CSV with a header row. Cells that a spreadsheet could take for a formula are prefixed with an apostrophe. */
  async exportCsv(filter: AuditFilter = {}): Promise<string> {
    const lines = [csvColumns.join(',')];
    for (const row of (await this.query(filter)).reverse()) {
      lines.push([new Date(row.at).toISOString(), ...csvColumns.slice(1).map((column) => row[column as keyof AuditRecord])].map(csvCell).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  async clear(): Promise<void> {
    await this.db.clear('audit');
    this.#listeners.forEach((listener) => listener());
  }
}
