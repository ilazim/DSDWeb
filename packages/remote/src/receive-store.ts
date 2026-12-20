// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';
import { receivePreferencesSchema, type ReceivePreferences } from './protocol';

export interface ReceivePreferenceKey { device: string; host: string; receiver: string }

interface PreferenceDb extends DBSchema {
  receive: { key: [string, string, string]; value: ReceivePreferences };
}

/** Client-local store. Keep the acknowledged request in memory if IndexedDB is unavailable. */
export function createReceivePreferenceStore(database = 'dsdweb-remote-receive') {
  const session = new Map<string, ReceivePreferences>();
  const keyOf = ({ device, host, receiver }: ReceivePreferenceKey): PreferenceDb['receive']['key'] => [device, host, receiver];
  const open = () => openDB<PreferenceDb>(database, 1, { upgrade: (db) => { db.createObjectStore('receive'); } });
  return {
    async load(identity: ReceivePreferenceKey): Promise<ReceivePreferences | undefined> {
      const key = keyOf(identity);
      const sessionKey = JSON.stringify(key);
      const local = session.get(sessionKey);
      if (local) return receivePreferencesSchema.parse(local);
      try {
        const db = await open();
        try {
          const stored = receivePreferencesSchema.safeParse(await db.get('receive', key));
          const newer = session.get(sessionKey);
          return newer ? receivePreferencesSchema.parse(newer) : (stored.success ? stored.data : undefined);
        } finally { db.close(); }
      } catch {
        const current = session.get(sessionKey);
        return current ? receivePreferencesSchema.parse(current) : undefined;
      }
    },
    async save(identity: ReceivePreferenceKey, preferences: ReceivePreferences): Promise<void> {
      const key = keyOf(identity);
      const sessionKey = JSON.stringify(key);
      const saved = receivePreferencesSchema.parse(preferences);
      session.set(sessionKey, saved);
      try {
        const db = await open();
        try {
          if (session.get(sessionKey) === saved) await db.put('receive', saved, key);
        } finally { db.close(); }
      } catch { /* Still available in this browser session. */ }
    },
  };
}
