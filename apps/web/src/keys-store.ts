// SPDX-License-Identifier: GPL-3.0-or-later
import { openKeyStore, type KeyProfile } from '@dsdweb/keys';
import { radioKeySchema, type RadioKey } from '@dsdweb/shared';

export const selectedKeysKey = 'dsdweb.keys-selected';
export const database = 'dsdweb-device-keys';

/** Kinds the form can build from one value; structured kinds (keyrings, maps, keystreams, TETRA) are not offered. */
export const simpleKinds = [
  'basic-privacy', 'hytera-bp', 'aes', 'rc4-des', 'nxdn-dpmr-scrambler', 'tyt-bp', 'tyt-pc4', 'retevis-rc2', 'tyt-aes',
  'baofeng-pc5', 'csi-ee72', 'kenwood-scrambler', 'anytone-bp', 'm17-scrambler', 'm17-aes',
] as const;
export type SimpleKind = (typeof simpleKinds)[number];

const numeric = new Set<string>(['basic-privacy', 'nxdn-dpmr-scrambler', 'kenwood-scrambler']);

export function buildKey(kind: SimpleKind, text: string): RadioKey {
  const value = numeric.has(kind) ? Number(text.trim()) : text.trim();
  const parsed = radioKeySchema.safeParse({ kind, value });
  if (!parsed.success) throw new Error('Invalid key value for this kind');
  return parsed.data;
}

export const kindLabel = (profile: Pick<KeyProfile, 'keys'>) => [...new Set(profile.keys.map(({ kind }) => kind))].join(', ');

export const loadSelectedProfile = () => localStorage.getItem(selectedKeysKey) ?? '';
export function saveSelectedProfile(id: string) {
  if (id) localStorage.setItem(selectedKeysKey, id); else localStorage.removeItem(selectedKeysKey);
}

/** Keys of the selected profile for `engine.start`, or undefined when none is selected or readable. */
export async function selectedSessionKeys(): Promise<RadioKey[] | undefined> {
  const id = loadSelectedProfile();
  if (!id || typeof indexedDB === 'undefined') return undefined;
  const store = await openKeyStore(database);
  try { return (await store.get(id))?.keys; } catch { return undefined; } finally { store.close(); }
}
