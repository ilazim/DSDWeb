// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { fingerprintFromSdp } from './channel';
import { RemoteError } from './client';
import { lengthPrefixed, randomToken, toBase64Url } from './encoding';
import { verifySignature, type Identity } from './identity';
import { decodePairOffer, encodePairOffer } from './pairing';
import { publicKeySchema, signatureSchema } from './protocol';
import { maxSignalText, type SignalDescription, type SignalingAdapter, type SignalSender } from './signaling';

/** What the adapter needs from a Realtime channel. `@supabase/supabase-js` channels fit; tests use a fake. */
export interface RealtimeChannelLike {
  on(type: string, filter: Record<string, unknown>, callback: (message: any) => void): unknown;
  subscribe(callback?: (status: string, error?: Error) => void): unknown;
  send(message: { type: 'broadcast'; event: string; payload: unknown }): Promise<unknown>;
  unsubscribe(): Promise<unknown>;
}
export interface RealtimeClientLike {
  channel(topic: string, options: { config: { private: boolean; broadcast: { self: boolean } } }): RealtimeChannelLike;
}

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const offerMessage = z.strictObject({ id: idSchema, expires: z.number().int().positive(), pair: z.string().min(1).max(maxSignalText) });
const answerMessage = z.strictObject({ id: idSchema, to: publicKeySchema, sdp: z.string().min(1).max(32 * 1024), proof: signatureSchema });

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * One channel per member: `remote:<server id>:<user id>`. Only that user and the server's owner can join it (a Realtime policy,
 * see supabase/migrations/20261218000100_remote_members.sql), so a member never sees another member's offer or candidates.
 */
export const signalingTopic = (serverId: string, userId: string) => `remote:${serverId}:${userId}`;

async function offerBinding(topic: string, id: string, expires: number) {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', lengthPrefixed('dsdweb-remote/v1/account-offer', [topic, id, String(expires)]))));
}

function answerStatement(topic: string, id: string, to: string, sdp: string) {
  return lengthPrefixed('dsdweb-remote/v1/account-answer', [topic, id, to, sdp]);
}

export interface RealtimeSignalingOptions {
  client: RealtimeClientLike;
  serverId: string;
  /** The host's public key. A client pins it from the invite; the host uses its own. */
  hostKey: string;
  /** The signed-in account. A client joins only its own channel. */
  userId?: string;
  /** Device identity on the member side; receiver identity on the host side. */
  identity?: Identity;
  /** The member's signed name, sent with the offer. */
  name?: string;
  /** How long a client waits for an answer. */
  timeoutMs?: number;
  /** How often the client repeats its offer while waiting (default 4 s). */
  resendMs?: number;
  onError?: (error: Error) => void;
}

const maxPending = 4;
const maxSeen = 256;
const maxChannels = 60;
const offerLifetimeMs = 60_000;

type Joined = { channel: RealtimeChannelLike; ready: Promise<void>; close(): void };

/**
 * Realtime RLS restricts each private channel to the receiver owner and one account. Offers and answers
 * are signed for that channel and request, and the connection proves both identities again.
 */
export class RealtimeSignaling implements SignalingAdapter {
  readonly #options: RealtimeSignalingOptions;
  readonly #hostChannels = new Map<string, Joined>();
  #onOffer?: (user: string, joined: Joined, payload: unknown) => void;

  constructor(options: RealtimeSignalingOptions) { this.#options = options; }

  #join(userId: string, handlers: { offer?: (payload: unknown) => void; answer?: (payload: unknown) => void }): Joined {
    const { client, serverId, onError } = this.#options;
    if (!uuid.test(serverId) || !uuid.test(userId)) throw new TypeError('Invalid server or account id.');
    const channel = client.channel(signalingTopic(serverId, userId), { config: { private: true, broadcast: { self: false } } });
    if (handlers.offer) channel.on('broadcast', { event: 'offer' }, (message) => handlers.offer!(message?.payload));
    if (handlers.answer) channel.on('broadcast', { event: 'answer' }, (message) => handlers.answer!(message?.payload));
    let closing = false;
    const ready = new Promise<void>((resolve, reject) => {
      channel.subscribe((status, error) => {
        if (closing) return;
        if (status === 'SUBSCRIBED') resolve();
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          const failure = new Error('Could not join the signaling channel. Check that you are signed in and still a member.', { cause: error });
          reject(failure);
          onError?.(failure);
        }
      });
    });
    ready.catch(() => undefined);
    return { channel, ready, close: () => { closing = true; void channel.unsubscribe().catch(() => undefined); } };
  }

  async offer(offer: SignalDescription, signal?: AbortSignal): Promise<SignalDescription> {
    const { identity, hostKey, serverId, userId, name = 'Browser', timeoutMs = 30_000 } = this.#options;
    if (!identity || !userId) throw new Error('This adapter has no client side');
    if (offer.type !== 'offer') throw new TypeError('expected an offer');
    signal?.throwIfAborted();
    const id = randomToken();
    const expires = Date.now() + offerLifetimeMs;
    const topic = signalingTopic(serverId, userId);
    const pair = await encodePairOffer(identity, { hostKey, name, offer, inviteId: await offerBinding(topic, id, expires) });
    signal?.throwIfAborted();
    let settle!: (answer: SignalDescription) => void;
    const answered = new Promise<SignalDescription>((resolve) => { settle = resolve; });
    const joined = this.#join(userId, {
      answer: async (payload) => {
        const parsed = answerMessage.safeParse(payload);
        if (!parsed.success || parsed.data.id !== id || parsed.data.to !== identity.publicKey) return;
        const { sdp, to, proof } = parsed.data;
        try { fingerprintFromSdp(sdp); } catch { return; }
        if (await verifySignature(hostKey, answerStatement(topic, id, to, sdp), proof)) settle({ type: 'answer', sdp });
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resend: ReturnType<typeof setInterval> | undefined;
    let abort: (() => void) | undefined;
    let finished = false;
    try {
      const send = () => joined.channel.send({ type: 'broadcast', event: 'offer', payload: { id, expires, pair } });
      return await Promise.race([
        joined.ready.then(async () => {
          if (finished) throw new Error('The signaling request ended.');
          // The host picks up new members on its next directory refresh. Repeat until it answers.
          resend = setInterval(() => { void send().catch(() => undefined); }, this.#options.resendMs ?? 4000);
          await send();
          return answered;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new RemoteError('timeout', 'The receiver did not answer. It may be offline, or sharing may be off.')), timeoutMs);
          abort = () => reject(signal?.reason);
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) abort();
        }),
      ]);
    } finally {
      finished = true;
      clearTimeout(timer);
      clearInterval(resend);
      if (abort) signal?.removeEventListener('abort', abort);
      joined.close();
    }
  }

  /**
   * Host side. Listens on the channel of every member passed to `setMembers` (the account directory's list, refreshed by the caller)
   * and on no other. An offer is handed to `handler` with the account of the channel it arrived on.
   */
  listen(handler: (offer: SignalDescription, from?: SignalSender) => Promise<SignalDescription>): () => void {
    const { hostKey, identity, serverId, onError } = this.#options;
    if (!identity || identity.publicKey !== hostKey) throw new Error('This adapter has no receiver identity');
    const seen = new Map<string, number>();
    const pending = new Map<Joined, number>();
    this.#onOffer = (user, joined, payload) => {
      const message = offerMessage.safeParse(payload);
      if (!message.success || this.#hostChannels.get(user) !== joined || (pending.get(joined) ?? 0) >= maxPending) return;
      const { id, expires, pair } = message.data;
      const request = `${user}:${id}`;
      const now = Date.now();
      for (const [previous, deadline] of seen) if (deadline <= now) seen.delete(previous);
      if (expires <= now || expires > now + 2 * offerLifetimeMs || seen.has(request) || seen.size >= maxSeen) return;
      pending.set(joined, (pending.get(joined) ?? 0) + 1);
      void (async () => {
        const topic = signalingTopic(serverId, user);
        const binding = await offerBinding(topic, id, expires);
        const pairOffer = await decodePairOffer(pair, hostKey);
        if (pairOffer.inviteId !== binding || this.#hostChannels.get(user) !== joined) return;
        if (expires <= Date.now() || seen.has(request) || seen.size >= maxSeen) return;
        seen.set(request, expires);
        const answer = await handler(pairOffer.offer, { clientKey: pairOffer.clientKey, name: pairOffer.name, userId: user });
        if (answer.type !== 'answer') return;
        const to = pairOffer.clientKey;
        const { sdp } = answer;
        const proof = await identity.sign(answerStatement(topic, id, to, sdp));
        if (expires <= Date.now() || this.#hostChannels.get(user) !== joined) return;
        await joined.channel.send({ type: 'broadcast', event: 'answer', payload: { id, to, sdp, proof } });
      })().catch((error: unknown) => { if (error instanceof Error && !(error instanceof TypeError)) onError?.(error); })
        .finally(() => {
          const remaining = (pending.get(joined) ?? 1) - 1;
          if (remaining) pending.set(joined, remaining);
          else pending.delete(joined);
        });
    };
    this.setMembers([...this.#hostChannels.keys()]);
    return () => {
      for (const joined of this.#hostChannels.values()) joined.close();
      this.#hostChannels.clear();
      this.#onOffer = undefined;
    };
  }

  /** The accounts whose channels the host serves. Channels of accounts that left are closed. */
  setMembers(userIds: readonly string[]) {
    const wanted = new Set(userIds.filter((id) => uuid.test(id)).slice(0, maxChannels));
    for (const [user, joined] of this.#hostChannels) {
      if (!wanted.has(user)) { joined.close(); this.#hostChannels.delete(user); }
    }
    if (!this.#onOffer) return;
    for (const user of wanted) {
      if (this.#hostChannels.has(user)) continue;
      const joined: Joined = this.#join(user, { offer: (payload) => this.#onOffer?.(user, joined, payload) });
      this.#hostChannels.set(user, joined);
    }
  }
}
