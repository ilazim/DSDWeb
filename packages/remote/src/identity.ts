// SPDX-License-Identifier: GPL-3.0-or-later
import { openDB, type DBSchema } from 'idb';
import { fromBase64Url, lengthPrefixed, toBase64Url } from './encoding';
import { defaultReceivePreferences, PROTOCOL_VERSION, type BandwidthMode, type ReceivePreferences } from './protocol';

const ecdsa = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const signAlgorithm = { name: 'ECDSA', hash: 'SHA-256' } as const;

export interface Identity {
  /** Uncompressed P-256 point, base64url. Safe to share. */
  readonly publicKey: string;
  /** Signs with the non-extractable private key. */
  sign(data: Uint8Array<ArrayBuffer>): Promise<string>;
}

interface IdentityDb extends DBSchema {
  identities: { key: string; value: { privateKey: CryptoKey; publicKey: CryptoKey } };
}

const openStore = (database: string) => openDB<IdentityDb>(database, 1, {
  upgrade: (db) => db.createObjectStore('identities'),
});

async function toIdentity(pair: { privateKey: CryptoKey; publicKey: CryptoKey }): Promise<Identity> {
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  return {
    publicKey,
    async sign(data) {
      return toBase64Url(new Uint8Array(await crypto.subtle.sign(signAlgorithm, pair.privateKey, data)));
    },
  };
}

/**
 * Loads the identity stored under `name`, creating it on first use. The private key is generated
 * non-extractable and stored as a CryptoKey, so it can be used by this browser profile but never read.
 */
export async function openIdentity(name: string, database = 'dsdweb-remote-identity'): Promise<Identity> {
  const db = await openStore(database);
  try {
    const stored = await db.get('identities', name);
    if (stored) return await toIdentity(stored);
    const created = await crypto.subtle.generateKey(ecdsa, false, ['sign', 'verify']);
    // A concurrent open may have won the race; keep whichever was stored first.
    const tx = db.transaction('identities', 'readwrite');
    const existing = await tx.store.get(name);
    if (!existing) await tx.store.put(created, name);
    await tx.done;
    return await toIdentity(existing ?? created);
  } finally { db.close(); }
}

export async function generateIdentity(): Promise<Identity> {
  return toIdentity(await crypto.subtle.generateKey(ecdsa, false, ['sign', 'verify']));
}

export async function deleteIdentity(name: string, database = 'dsdweb-remote-identity') {
  const db = await openStore(database);
  try { await db.delete('identities', name); } finally { db.close(); }
}

export async function verifySignature(publicKey: string, data: Uint8Array<ArrayBuffer>, signature: string): Promise<boolean> {
  try {
    const raw = fromBase64Url(publicKey);
    const sig = fromBase64Url(signature);
    if (raw.length !== 65 || raw[0] !== 4 || sig.length !== 64) return false;
    const key = await crypto.subtle.importKey('raw', raw, ecdsa, false, ['verify']);
    return await crypto.subtle.verify(signAlgorithm, key, sig, data);
  } catch { return false; }
}

/** Constant-time comparison for equal-length strings; unequal lengths return false. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/** What the host signs: its DTLS fingerprint, the client's nonce and its own nonce, bound to both keys. */
export function hostStatement(fields: { fingerprint: string; clientNonce: string; hostNonce: string; hostKey: string; clientKey: string }) {
  return lengthPrefixed(`dsdweb-remote/v${PROTOCOL_VERSION}/host`, [fields.fingerprint, fields.clientNonce, fields.hostNonce, fields.hostKey, fields.clientKey]);
}

/** What the client signs: both fingerprints and both nonces, so the signature is good for this session only. */
export function clientStatement(fields: { hostFingerprint: string; clientFingerprint: string; clientNonce: string; hostNonce: string; hostKey: string; clientKey: string;
  mode?: BandwidthMode; receivePreferences?: ReceivePreferences }) {
  const { selection, audioMode } = fields.receivePreferences ?? defaultReceivePreferences;
  return lengthPrefixed(`dsdweb-remote/v${PROTOCOL_VERSION}/client`, [fields.hostFingerprint, fields.clientFingerprint, fields.clientNonce,
    fields.hostNonce, fields.hostKey, fields.clientKey, fields.mode ?? 'full', audioMode, selection.kind,
    ...(selection.kind === 'only' ? selection.ids.map(String) : [])]);
}

/**
 * A short code both people can read out to each other, from both public keys. 5 groups of 4 digits
 * (about 66 bits). The same value results whichever side computes it.
 */
export async function safetyNumber(keyA: string, keyB: string): Promise<string> {
  const [first, second] = [keyA, keyB].sort();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', lengthPrefixed('dsdweb-remote/v1/safety', [first!, second!])));
  const groups: string[] = [];
  for (let index = 0; index < 5; index++) {
    const value = ((digest[index * 3]! << 16) | (digest[index * 3 + 1]! << 8) | digest[index * 3 + 2]!) % 10000;
    groups.push(String(value).padStart(4, '0'));
  }
  return groups.join(' ');
}

/** A short code for a single key, such as the one shown with an invite. 3 groups of 4 hex characters. */
export async function keyFingerprint(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', lengthPrefixed('dsdweb-remote/v1/key', [publicKey])));
  return Array.from(digest.subarray(0, 6), (byte) => byte.toString(16).padStart(2, '0')).join('').match(/.{4}/g)!.join('-');
}
