// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';

interface HostCredentialDb extends DBSchema {
  owners: { key: string; value: string };
}

/** Scoped by hosted project and host key; never part of account sync or a recipient's invite. */
export function hostCredential(project: string, hostKey: string, create: true): Promise<string>;
export function hostCredential(project: string, hostKey: string, create: boolean): Promise<string | undefined>;
export async function hostCredential(project: string, hostKey: string, create: boolean): Promise<string | undefined> {
  const db = await openDB<HostCredentialDb>('dsdweb-remote-host-access', 1, {
    upgrade: (database) => database.createObjectStore('owners'),
  });
  const key = JSON.stringify([project, hostKey]);
  try {
    if (!create) return await db.get('owners', key);
    const tx = db.transaction('owners', 'readwrite');
    let credential = await tx.store.get(key);
    if (!credential) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      credential = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      await tx.store.add(credential, key);
    }
    await tx.done;
    return credential;
  } finally { db.close(); }
}
