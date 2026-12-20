// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';
import type { RemoteJoined } from './remote-directory';

export interface SavedInviteAccess {
  /** Local identity name is derived from this hash, keeping different invites' device keys separate. */
  key: string;
  credential: string;
  receiver?: RemoteJoined;
}

interface InviteAccessDb extends DBSchema {
  grants: { key: string; value: SavedInviteAccess };
}

export async function openInviteAccessStore() {
  const db = await openDB<InviteAccessDb>('dsdweb-remote-invite-access', 1, {
    upgrade: (database) => database.createObjectStore('grants', { keyPath: 'key' }),
  });
  return {
    close: () => db.close(),
    list: () => db.getAll('grants'),
    get: (key: string) => db.get('grants', key),
    forget: (key: string) => db.delete('grants', key),
    async prepare(key: string): Promise<SavedInviteAccess> {
      const tx = db.transaction('grants', 'readwrite');
      let saved = await tx.store.get(key);
      if (!saved) {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        const credential = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
        saved = { key, credential };
        await tx.store.put(saved);
      }
      await tx.done;
      return saved;
    },
    async remember(saved: SavedInviteAccess, receiver: RemoteJoined) {
      const tx = db.transaction('grants', 'readwrite');
      if ((await tx.store.get(saved.key))?.credential === saved.credential) await tx.store.put({ ...saved, receiver });
      await tx.done;
    },
  };
}
