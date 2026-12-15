// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { fingerprintFromSdp } from './channel';
import { randomToken } from './encoding';
import type { Identity } from './identity';
import { decodePairOffer, encodePairOffer } from './pairing';
import { publicKeySchema } from './protocol';
import { maxSignalText, type SignalDescription, type SignalingAdapter, type SignalSender } from './signaling';

/** What the adapter needs from a Realtime channel. `@supabase/supabase-js` channels fit; tests use a fake. */
export interface RealtimeChannelLike {
  on(type: string, filter: Record<string, unknown>, callback: (message: any) => void): unknown;
  subscribe(callback?: (status: string, error?: Error) => void): unknown;
  send(message: { type: 'broadcast'; event: string; payload: unknown }): Promise<unknown>;
  track(payload: Record<string, unknown>): Promise<unknown>;
  presenceState(): Record<string, unknown[]>;
  unsubscribe(): Promise<unknown>;
}
export interface RealtimeClientLike {
  channel(topic: string, options: { config: { private: boolean; broadcast: { self: boolean }; presence: { key: string } } }): RealtimeChannelLike;
}

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const offerMessage = z.strictObject({ id: idSchema, pair: z.string().min(1).max(maxSignalText) });
const answerMessage = z.strictObject({ id: idSchema, to: publicKeySchema, sdp: z.string().min(1).max(32 * 1024) });
const presenceSchema = z.strictObject({
  kind: z.enum(['host', 'member']),
  name: z.string().max(64).regex(/^[^\u0000-\u001f\u007f]*$/),
  key: publicKeySchema.optional(),
});
export type PresenceEntry = z.infer<typeof presenceSchema>;

export const signalingTopic = (serverId: string) => `remote:${serverId}`;

export interface RealtimeSignalingOptions {
  client: RealtimeClientLike;
  serverId: string;
  /** The host's public key. A client pins it from the invite; the host uses its own. */
  hostKey: string;
  /** Client side: the device key that signs offers. */
  identity?: Identity;
  /** Shown to other participants through presence, and sent to the host with the offer. */
  name?: string;
  /** How long a client waits for an answer. */
  timeoutMs?: number;
  /** Called when who is online changes (entries that do not parse are ignored). */
  onPresence?: (entries: PresenceEntry[]) => void;
  onError?: (error: Error) => void;
}

const maxPending = 4;
const maxSeen = 256;

/**
 * Signaling over a Supabase Realtime private channel `remote:<server id>`. Joining it, and every broadcast and presence
 * message on it, is allowed by row-level security only to the server's owner and its current members. It carries session
 * descriptions (which include the ICE candidates, gathered before sending) and presence, never radio data. It is not trusted
 * for identity: the offer is signed by the device key, and the connection itself proves the host key to the client.
 */
export class RealtimeSignaling implements SignalingAdapter {
  readonly #options: RealtimeSignalingOptions;

  constructor(options: RealtimeSignalingOptions) { this.#options = options; }

  #join(track: PresenceEntry, key: string, handlers: { offer?: (payload: unknown) => void; answer?: (payload: unknown) => void } = {}) {
    const { client, serverId, onPresence, onError } = this.#options;
    const channel = client.channel(signalingTopic(serverId), { config: { private: true, broadcast: { self: false }, presence: { key } } });
    if (handlers.offer) channel.on('broadcast', { event: 'offer' }, (message) => handlers.offer!(message?.payload));
    if (handlers.answer) channel.on('broadcast', { event: 'answer' }, (message) => handlers.answer!(message?.payload));
    channel.on('presence', { event: 'sync' }, () => {
      if (!onPresence) return;
      const entries: PresenceEntry[] = [];
      for (const list of Object.values(channel.presenceState())) {
        for (const item of list) { const parsed = presenceSchema.safeParse(item); if (parsed.success) entries.push(parsed.data); }
      }
      onPresence(entries);
    });
    const ready = new Promise<void>((resolve, reject) => {
      channel.subscribe((status, error) => {
        if (status === 'SUBSCRIBED') resolve();
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          const failure = new Error('Could not join the signaling channel. Check that you are signed in and still a member.', { cause: error });
          reject(failure);
          onError?.(failure);
        }
      });
    }).then(() => channel.track(track)).then(() => undefined);
    ready.catch(() => undefined);
    return { channel, ready, close: () => { void channel.unsubscribe().catch(() => undefined); } };
  }

  /** Joins the channel only to publish presence and report who is online, until the returned function is called. */
  watch(entry: PresenceEntry = { kind: 'member', name: this.#options.name ?? '' }): () => void {
    const joined = this.#join(entry, randomToken());
    return joined.close;
  }

  async offer(offer: SignalDescription): Promise<SignalDescription> {
    const { identity, hostKey, name = 'Browser', timeoutMs = 30_000 } = this.#options;
    if (!identity) throw new Error('This adapter has no client side');
    if (offer.type !== 'offer') throw new TypeError('expected an offer');
    const id = randomToken();
    const pair = await encodePairOffer(identity, { hostKey, name, offer });
    let settle!: (answer: SignalDescription) => void;
    const answered = new Promise<SignalDescription>((resolve) => { settle = resolve; });
    const joined = this.#join({ kind: 'member', name, key: identity.publicKey }, identity.publicKey, {
      answer: (payload) => {
        const parsed = answerMessage.safeParse(payload);
        // Anyone on the channel can send this; only an answer for this request and this device is considered.
        // A forged one fails later, when the host's signature does not match the fingerprint in it.
        if (!parsed.success || parsed.data.id !== id || parsed.data.to !== identity.publicKey) return;
        try { fingerprintFromSdp(parsed.data.sdp); } catch { return; }
        settle({ type: 'answer', sdp: parsed.data.sdp });
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await joined.ready;
      await joined.channel.send({ type: 'broadcast', event: 'offer', payload: { id, pair } });
      return await Promise.race([
        answered,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The receiver did not answer. It may be offline, or sharing may be off.')), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); joined.close(); }
  }

  listen(handler: (offer: SignalDescription, from?: SignalSender) => Promise<SignalDescription>): () => void {
    const { hostKey, name = 'Receiver', onError } = this.#options;
    const seen = new Set<string>();
    let pending = 0;
    let stopped = false;
    const joined = this.#join({ kind: 'host', name, key: hostKey }, hostKey, {
      offer: (payload) => {
        const message = offerMessage.safeParse(payload);
        if (!message.success || seen.has(message.data.id) || pending >= maxPending || stopped) return;
        seen.add(message.data.id);
        if (seen.size > maxSeen) seen.delete(seen.values().next().value!);
        pending += 1;
        void (async () => {
          // The device signed this offer for this host; whether it is a member is for the handler to decide.
          const pairOffer = await decodePairOffer(message.data.pair, hostKey);
          const answer = await handler(pairOffer.offer, { clientKey: pairOffer.clientKey, name: pairOffer.name });
          if (stopped || answer.type !== 'answer') return;
          await joined.channel.send({ type: 'broadcast', event: 'answer', payload: { id: message.data.id, to: pairOffer.clientKey, sdp: answer.sdp } });
        })().catch((error: unknown) => { if (error instanceof Error && !(error instanceof TypeError)) onError?.(error); }).finally(() => { pending -= 1; });
      },
    });
    return () => { stopped = true; joined.close(); };
  }
}
