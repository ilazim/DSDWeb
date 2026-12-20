// SPDX-License-Identifier: GPL-3.0-or-later

/** Counts of encrypted calls on the air inside what this client's role permits, as the host sends them. No identity in them. */
export interface EncryptionCounts { encrypted: number; decrypted: number }

const count = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : 0;

/** Reads the host's counts from a `call` frame. Anything unexpected reads as nothing encrypted. */
export function encryptionCounts(frame: Record<string, unknown>): EncryptionCounts | undefined {
  const encrypted = count(frame.encrypted);
  return encrypted > 0 ? { encrypted, decrypted: Math.min(count(frame.decrypted), encrypted) } : undefined;
}

/** The encrypted calls on the air that the role's own slots do not show, so the quiet line has something to say. */
export function unshownEncrypted(counts: EncryptionCounts | undefined, slots: readonly Record<string, any>[]): number {
  return Math.max(0, (counts?.encrypted ?? 0) - slots.filter((slot) => slot.state === 2 && slot.enc === true).length);
}

/** The algorithm as the call reports it, shown as a number, never named: the wire value is not a promise about the cipher. */
export const algorithmText = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255
  ? `0x${value.toString(16).toUpperCase().padStart(2, '0')}` : undefined;

export const keyIdText = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65535
  ? String(value) : undefined;
