// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { fingerprintFromSdp } from './channel';
import { fromBase64Url, toBase64Url } from './encoding';

/** A complete session description: ICE gathering has finished, so it carries every candidate and no trickle is needed. */
export interface SignalDescription {
  type: 'offer' | 'answer';
  sdp: string;
}

const maxSdp = 32 * 1024;
export const maxSignalText = 16 * 1024;
const prefix = 'dsdweb1.';
const descriptionSchema = z.strictObject({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1).max(maxSdp) });

/**
 * Moves session descriptions between the two sides. It carries no radio data and is not trusted:
 * the host's identity is proven inside the connection, against the key pinned from the invite.
 */
export interface SignalingAdapter {
  /** Client side: delivers an offer to the host and resolves with its answer. */
  offer(offer: SignalDescription, signal?: AbortSignal): Promise<SignalDescription>;
  /** Host side: handles incoming offers until the returned function is called. `from` is set by adapters whose offers are signed by a device key. */
  listen(handler: (offer: SignalDescription, from?: SignalSender) => Promise<SignalDescription>): () => void;
}

/** The device that signed an offer, as far as the adapter could check (key and signature, not membership). */
export interface SignalSender { clientKey: string; name: string; /** The account of the channel the offer arrived on (internet mode). */ userId?: string }

async function pipe(data: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream, limit: number) {
  const writer = stream.writable.getWriter();
  void writer.write(data).then(() => writer.close()).catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { void reader.cancel(); throw new RangeError('signal too large'); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

export const deflateBytes = (data: Uint8Array<ArrayBuffer>, limit: number) => pipe(data, new CompressionStream('deflate-raw'), limit);
export const inflateBytes = (data: Uint8Array<ArrayBuffer>, limit: number) => pipe(data, new DecompressionStream('deflate-raw'), limit);

/** Compact text for a QR code or copy-paste: `dsdweb1.` plus deflated JSON, base64url. */
export async function encodeSignal(description: SignalDescription): Promise<string> {
  const parsed = descriptionSchema.parse(description);
  fingerprintFromSdp(parsed.sdp);
  const json = new TextEncoder().encode(JSON.stringify(parsed));
  const text = prefix + toBase64Url(await pipe(json, new CompressionStream('deflate-raw'), maxSignalText));
  if (text.length > maxSignalText) throw new RangeError('signal too large');
  return text;
}

export async function decodeSignal(text: string): Promise<SignalDescription> {
  const trimmed = text.replace(/\s+/g, '');
  if (trimmed.length > maxSignalText || !trimmed.startsWith(prefix)) throw new TypeError('not a DSDWeb connection code');
  const compressed = fromBase64Url(trimmed.slice(prefix.length));
  const json = await pipe(compressed, new DecompressionStream('deflate-raw'), maxSdp * 2);
  const parsed = descriptionSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)));
  fingerprintFromSdp(parsed.sdp);
  return parsed;
}

export interface ManualClientIO {
  /** Show the offer code (as text or a QR code) for the host to read. */
  showOffer(code: string): void | Promise<void>;
  /** Resolve with the answer code the host shows, once the user has pasted or scanned it. */
  readAnswer(): Promise<string>;
}

/**
 * Pairing by QR code or copy-paste, with no network. On the client, `offer()` shows the code and waits for
 * the answer. On the host, `accept()` takes a pasted offer code and returns the answer code to show.
 */
export class ManualSignaling implements SignalingAdapter {
  #handler?: (offer: SignalDescription) => Promise<SignalDescription>;

  constructor(private readonly io?: ManualClientIO) {}

  async offer(offer: SignalDescription): Promise<SignalDescription> {
    if (!this.io) throw new Error('This adapter has no client side');
    await this.io.showOffer(await encodeSignal(offer));
    const answer = await decodeSignal(await this.io.readAnswer());
    if (answer.type !== 'answer') throw new TypeError('expected an answer code');
    return answer;
  }

  listen(handler: (offer: SignalDescription) => Promise<SignalDescription>): () => void {
    this.#handler = handler;
    return () => { if (this.#handler === handler) this.#handler = undefined; };
  }

  async accept(offerCode: string): Promise<string> {
    if (!this.#handler) throw new Error('Not listening');
    const offer = await decodeSignal(offerCode);
    if (offer.type !== 'offer') throw new TypeError('expected an offer code');
    return encodeSignal(await this.#handler(offer));
  }
}
