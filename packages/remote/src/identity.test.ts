// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { clientStatement, generateIdentity, hostStatement, keyFingerprint, openIdentity, safetyNumber, timingSafeEqual, verifySignature } from './identity';
import { fromBase64Url, toBase64Url } from './encoding';

const bytes = new TextEncoder().encode('data');

test('signs with a key that verifies against the public key only', async () => {
  const [a, b] = await Promise.all([generateIdentity(), generateIdentity()]);
  expect(fromBase64Url(a.publicKey)).toHaveLength(65);
  const signature = await a.sign(bytes);
  expect(await verifySignature(a.publicKey, bytes, signature)).toBe(true);
  expect(await verifySignature(b.publicKey, bytes, signature)).toBe(false);
  expect(await verifySignature(a.publicKey, new TextEncoder().encode('other'), signature)).toBe(false);
});

test('rejects malformed keys and signatures without throwing', async () => {
  const a = await generateIdentity();
  const signature = await a.sign(bytes);
  for (const key of ['', 'not base64!', toBase64Url(new Uint8Array(65)), toBase64Url(new Uint8Array(64))]) {
    expect(await verifySignature(key, bytes, signature)).toBe(false);
  }
  for (const bad of ['', '!!', toBase64Url(new Uint8Array(64)), toBase64Url(new Uint8Array(63)), signature.slice(0, -2)]) {
    expect(await verifySignature(a.publicKey, bytes, bad)).toBe(false);
  }
});

test('the stored private key is not extractable and survives a reopen', async () => {
  const database = crypto.randomUUID();
  const first = await openIdentity('host', database);
  const again = await openIdentity('host', database);
  expect(again.publicKey).toBe(first.publicKey);
  expect((await openIdentity('other', database)).publicKey).not.toBe(first.publicKey);
  // The stored record holds CryptoKeys: private is non-extractable, so exporting must fail.
  const { openDB } = await import('idb');
  const db = await openDB(database);
  const stored = await db.get('identities', 'host') as { privateKey: CryptoKey; publicKey: CryptoKey };
  db.close();
  expect(stored.privateKey.extractable).toBe(false);
  await expect(crypto.subtle.exportKey('pkcs8', stored.privateKey)).rejects.toThrow();
  await expect(crypto.subtle.exportKey('jwk', stored.privateKey)).rejects.toThrow();
});

test('concurrent first opens settle on one identity', async () => {
  const database = crypto.randomUUID();
  const all = await Promise.all([1, 2, 3, 4].map(() => openIdentity('host', database)));
  expect(new Set(all.map((identity) => identity.publicKey)).size).toBe(1);
});

test('statements differ in every field, so none can be swapped for another', () => {
  const host = { fingerprint: 'f1', clientNonce: 'c1', hostNonce: 'h1', hostKey: 'hk', clientKey: 'ck' };
  const base = Buffer.from(hostStatement(host)).toString('hex');
  for (const key of Object.keys(host) as (keyof typeof host)[]) {
    expect(Buffer.from(hostStatement({ ...host, [key]: `${host[key]}x` })).toString('hex')).not.toBe(base);
  }
  // Moving a byte across a field boundary must not give the same bytes.
  expect(Buffer.from(hostStatement({ ...host, fingerprint: 'f', clientNonce: '1c1' })).toString('hex')).not.toBe(base);
  const client = { hostFingerprint: 'f1', clientFingerprint: 'f2', clientNonce: 'c', hostNonce: 'h', hostKey: 'hk', clientKey: 'ck' };
  expect(Buffer.from(clientStatement(client)).toString('hex')).not.toBe(Buffer.from(clientStatement({ ...client, hostFingerprint: 'f2', clientFingerprint: 'f1' })).toString('hex'));
  // A host signature is never valid as a client signature, because of the context string.
  expect(Buffer.from(hostStatement({ fingerprint: 'a', clientNonce: 'b', hostNonce: 'c', hostKey: 'd', clientKey: 'e' })).subarray(0, 24))
    .not.toEqual(Buffer.from(clientStatement({ hostFingerprint: 'a', clientFingerprint: 'x', clientNonce: 'b', hostNonce: 'c', hostKey: 'd', clientKey: 'e' })).subarray(0, 24));
});

test('safety number is the same from both sides and changes with either key', async () => {
  const [a, b, c] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const ab = await safetyNumber(a.publicKey, b.publicKey);
  expect(ab).toMatch(/^\d{4}( \d{4}){4}$/);
  expect(await safetyNumber(b.publicKey, a.publicKey)).toBe(ab);
  expect(await safetyNumber(a.publicKey, c.publicKey)).not.toBe(ab);
  expect(await safetyNumber(c.publicKey, b.publicKey)).not.toBe(ab);
  expect(await keyFingerprint(a.publicKey)).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){2}$/);
});

test('timingSafeEqual compares whole strings', () => {
  expect(timingSafeEqual('abc', 'abc')).toBe(true);
  expect(timingSafeEqual('abc', 'abd')).toBe(false);
  expect(timingSafeEqual('abc', 'ab')).toBe(false);
});
