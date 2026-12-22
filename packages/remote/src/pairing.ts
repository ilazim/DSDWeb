// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { fingerprintFromSdp } from './channel';
import { inviteTokenHash } from './device-claim';
import { fromBase64Url, lengthPrefixed, toBase64Url } from './encoding';
import { verifySignature, type Identity } from './identity';
import { publicKeySchema, signatureSchema } from './protocol';
import { deflateBytes, inflateBytes, maxSignalText, type SignalDescription } from './signaling';

const prefix = 'dsdweb-pair1.';
const maxSdp = 32 * 1024;

const wire = z.strictObject({
  v: z.literal(1),
  k: publicKeySchema,
  h: publicKeySchema,
  n: z.string().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]*$/),
  i: z.string().min(16).max(43).regex(/^[A-Za-z0-9_-]+$/).optional(),
  sdp: z.string().min(1).max(maxSdp),
  s: signatureSchema,
});

export interface PairOffer {
  clientKey: string;
  hostKey: string;
  name: string;
  /** The invite the device was given. Absent when a known device reconnects. */
  inviteId?: string;
  offer: SignalDescription;
}

/** Use the existing signed offer field to bind the offer to this hosted attempt and route. */
export async function hostedPairingId(inviteId: string, receiver: string, attempt: string, relay: boolean): Promise<string> {
  const digest = await inviteTokenHash(`dsdweb/receiver-attempt/v1:${inviteId}:${receiver}:${attempt}:${relay}`);
  const bytes = Uint8Array.from({ length: digest.length / 2 }, (_, index) => Number.parseInt(digest.slice(index * 2, index * 2 + 2), 16));
  return toBase64Url(bytes);
}

async function statement(fields: { sdp: string; clientKey: string; hostKey: string; name: string; inviteId?: string }) {
  const digest = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fields.sdp))));
  return lengthPrefixed('dsdweb-remote/v1/pair', [digest, fields.clientKey, fields.hostKey, fields.name, fields.inviteId ?? '']);
}

/**
 * The offer code a new device shows the host: the WebRTC offer plus the device key, its name and the invite id,
 * signed by the device key. The host sees who is asking before it answers, and the offer cannot be re-used
 * for another host, another name or another invite.
 */
export async function encodePairOffer(identity: Identity, fields: { hostKey: string; name: string; inviteId?: string; offer: SignalDescription }): Promise<string> {
  if (fields.offer.type !== 'offer') throw new TypeError('expected an offer');
  fingerprintFromSdp(fields.offer.sdp);
  const name = fields.name.trim();
  const s = await identity.sign(await statement({
    sdp: fields.offer.sdp, clientKey: identity.publicKey, hostKey: fields.hostKey, name, inviteId: fields.inviteId,
  }));
  const body = { v: 1, k: identity.publicKey, h: fields.hostKey, n: name, ...(fields.inviteId ? { i: fields.inviteId } : {}), sdp: fields.offer.sdp, s };
  wire.parse(body);
  const text = prefix + toBase64Url(await deflateBytes(new TextEncoder().encode(JSON.stringify(body)), maxSignalText));
  if (text.length > maxSignalText) throw new RangeError('pairing code too large');
  return text;
}

/** Decodes an offer code and checks that it was signed by the device key it names and is meant for `hostKey`. */
export async function decodePairOffer(text: string, hostKey: string): Promise<PairOffer> {
  const trimmed = text.replace(/\s+/g, '');
  if (trimmed.length > maxSignalText || !trimmed.startsWith(prefix)) throw new TypeError('not a DSDWeb pairing code');
  let parsed: z.infer<typeof wire>;
  try {
    const json = await inflateBytes(fromBase64Url(trimmed.slice(prefix.length)), maxSdp * 2);
    parsed = wire.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)));
    fingerprintFromSdp(parsed.sdp);
  } catch { throw new TypeError('not a valid DSDWeb pairing code'); }
  if (parsed.h !== hostKey) throw new TypeError('the pairing code is for another receiver');
  const valid = await verifySignature(parsed.k, await statement({
    sdp: parsed.sdp, clientKey: parsed.k, hostKey: parsed.h, name: parsed.n, inviteId: parsed.i,
  }), parsed.s);
  if (!valid) throw new TypeError('the pairing code was altered');
  return { clientKey: parsed.k, hostKey: parsed.h, name: parsed.n, ...(parsed.i ? { inviteId: parsed.i } : {}), offer: { type: 'offer', sdp: parsed.sdp } };
}
