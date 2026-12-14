// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';
import { sessionKeysSchema } from '@dsdweb/shared';
import { z } from 'zod';

const format = 'dsdweb-keys-v1';
const iterations = 600_000;
const maxFileSize = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
function base64(bytes: Uint8Array) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}
function unbase64(text: string) {
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}
const profileSchema = z.object({ id: z.uuid(), name: z.string().trim().min(1).max(200),
  keys: sessionKeysSchema.min(1) });
const profilesSchema = z.array(profileSchema).max(1000).refine(profiles =>
  new Set(profiles.map(({ id }) => id)).size === profiles.length);
export type KeyProfile = z.infer<typeof profileSchema>;

interface Ciphertext {
  iv: Uint8Array<ArrayBuffer>;
  bytes: ArrayBuffer;
}
interface KeyDb extends DBSchema {
  device: { key: 'wrapping-key'; value: CryptoKey };
  profiles: { key: string; value: Ciphertext };
}

async function encrypt(key: CryptoKey, context: string, value: unknown): Promise<Ciphertext> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(value));
  try {
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, plaintext);
    return { iv, bytes };
  } finally { plaintext.fill(0); }
}

async function decrypt(key: CryptoKey, context: string, { iv, bytes }: Ciphertext): Promise<unknown> {
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, bytes));
  try { return JSON.parse(decoder.decode(plaintext)); }
  finally { plaintext.fill(0); }
}

async function fileKey(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  if (!passphrase.trim()) throw new Error('Enter a passphrase for the key file');
  const bytes = encoder.encode(passphrase);
  try {
    const base = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, hash: 'SHA-256', iterations }, base,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { bytes.fill(0); }
}

const fileSchema = z.strictObject({ format: z.literal(format),
  salt: z.string().regex(/^[A-Za-z0-9+/]{22}==$/), iv: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
  ciphertext: z.base64(),
});

export async function openKeyStore(database = 'dsdweb-device-keys') {
  const db = await openDB<KeyDb>(database, 1, { upgrade(db) {
    db.createObjectStore('device');
    db.createObjectStore('profiles');
  } });
  let key: CryptoKey;
  try {
    const saved = await db.get('device', 'wrapping-key');
    if (saved) key = saved;
    else {
      const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const tx = db.transaction('device', 'readwrite');
      // Another tab may have initialized the store while generateKey was running.
      const existing = await tx.store.get('wrapping-key');
      key = existing ?? candidate;
      if (!existing) await tx.store.add(key, 'wrapping-key');
      await tx.done;
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const context = (id: string) => `${format}:profile:${id}`;
  async function read(id: string, entry: Ciphertext) {
    return profileSchema.parse(await decrypt(key, context(id), entry));
  }
  async function list() {
    const tx = db.transaction('profiles');
    const [ids, entries] = await Promise.all([tx.store.getAllKeys(), tx.store.getAll()]);
    await tx.done;
    return Promise.all(entries.map((entry, index) => read(ids[index], entry)));
  }

  return {
    close: () => db.close(),
    list,
    async get(id: string) {
      const entry = await db.get('profiles', id);
      return entry && read(id, entry);
    },
    async put(input: Omit<KeyProfile, 'id'> & { id?: string }) {
      const parsed = profileSchema.safeParse({ ...input, id: input.id ?? crypto.randomUUID() });
      if (!parsed.success) throw new Error('Invalid key profile');
      const profile = parsed.data;
      await db.put('profiles', await encrypt(key, context(profile.id), profile), profile.id);
      return profile;
    },
    async remove(id: string) { await db.delete('profiles', id); },
    async exportFile(passphrase: string) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const wrapped = await encrypt(await fileKey(passphrase, salt), format, profilesSchema.parse(await list()));
      const file = JSON.stringify({ format, salt: base64(salt), iv: base64(wrapped.iv),
        ciphertext: base64(new Uint8Array(wrapped.bytes)) });
      if (file.length > maxFileSize) throw new Error('Key file is too large');
      return file;
    },
    /** Merge by profile ID, with the imported profile replacing a matching local profile. */
    async importFile(file: string, passphrase: string) {
      if (file.length > maxFileSize) throw new Error('Key file is too large');
      let profiles: KeyProfile[];
      try {
        const { salt, iv, ciphertext } = fileSchema.parse(JSON.parse(file));
        const wrappingKey = await fileKey(passphrase, unbase64(salt));
        profiles = profilesSchema.parse(await decrypt(wrappingKey, format,
          { iv: unbase64(iv), bytes: unbase64(ciphertext).buffer }));
      } catch {
        throw new Error('Cannot open key file: invalid file or passphrase');
      }
      const entries = await Promise.all(profiles.map(profile => encrypt(key, context(profile.id), profile)));
      const tx = db.transaction('profiles', 'readwrite');
      await Promise.all(entries.map((entry, index) => tx.store.put(entry, profiles[index].id)));
      await tx.done;
      return profiles.length;
    },
  };
}
