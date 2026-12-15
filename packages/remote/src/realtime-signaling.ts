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

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * One channel per member: `remote:<server id>:<user id>`. Only that user and the server's owner can join it (a Realtime policy,
 * see supabase/migrations/20261218000100_remote_members.sql), so a member never sees another member's offer or candidates.
 */
export const signalingTopic = (serverId: string, userId: string) => `remote:${serverId}:${userId}`;

export interface RealtimeSignalingOptions {
  client: RealtimeClientLike;
  serverId: string;
  /** The host's public key. A client pins it from the invite; the host uses its own. */
  hostKey: string;
  /** The signed-in account. A client joins only its own channel. */
  userId?: string;
  /** Client side: the device key that signs offers. */
  identity?: Identity;
  /** Shown to other participants through presence, and sent to the host with the offer. */
  name?: string;
  /** How long a client waits for an answer. */
  timeoutMs?: number;
  /** How often the client repeats its offer while waiting (default 4 s). */
  resendMs?: number;
  /** Called when who is online changes (entries that do not parse are ignored). */
  onPresence?: (entries: PresenceEntry[]) => void;
  onError?: (error: Error) => void;
}

const maxPending = 4;
const maxSeen = 256;
const maxChannels = 60;

type Joined = { channel: RealtimeChannelLike; ready: Promise<void>; close(): void };

/**
 * Signaling over Supabase Realtime private channels, one per member. Joining one, and every broadcast and presence message
 * on it, is allowed by row-level security only to the server's owner and that member. It carries session
 * descriptions (which include the ICE candidates, gathered before sending) and presence, never radio data. It is not trusted
 * for identity: the offer is signed by the device key, and the connection itself proves the host key to the client.
 */
export class RealtimeSignaling implements SignalingAdapter {
  readonly #options: RealtimeSignalingOptions;
  readonly #hostChannels = new Map<string, Joined & { entries: PresenceEntry[] }>();
  #onOffer?: (user: string, payload: unknown) => void;
  #hostStopped = true;

  constructor(options: RealtimeSignalingOptions) { this.#options = options; }

  #join(userId: string, track: PresenceEntry, key: string, handlers: { offer?: (payload: unknown) => void; answer?: (payload: unknown) => void } = {}, onSync?: (entries: PresenceEntry[]) => void): Joined {
    const { client, serverId, onError } = this.#options;
    if (!uuid.test(serverId) || !uuid.test(userId)) throw new TypeError('Invalid server or account id.');
    const channel = client.channel(signalingTopic(serverId, userId), { config: { private: true, broadcast: { self: false }, presence: { key } } });
    if (handlers.offer) channel.on('broadcast', { event: 'offer' }, (message) => handlers.offer!(message?.payload));
    if (handlers.answer) channel.on('broadcast', { event: 'answer' }, (message) => handlers.answer!(message?.payload));
    channel.on('presence', { event: 'sync' }, () => {
      if (!onSync) return;
      const entries: PresenceEntry[] = [];
      for (const list of Object.values(channel.presenceState())) {
        for (const item of list) { const parsed = presenceSchema.safeParse(item); if (parsed.success) entries.push(parsed.data); }
      }
      onSync(entries);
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

  /** Client side: joins only its own channel to publish presence, until the returned function is called. */
  watch(entry: PresenceEntry = { kind: 'member', name: this.#options.name ?? '' }): () => void {
    const { userId, onPresence } = this.#options;
    if (!userId) throw new Error('This adapter has no account');
    return this.#join(userId, entry, randomToken(), {}, onPresence).close;
  }

  async offer(offer: SignalDescription): Promise<SignalDescription> {
    const { identity, hostKey, userId, name = 'Browser', timeoutMs = 30_000, onPresence } = this.#options;
    if (!identity || !userId) throw new Error('This adapter has no client side');
    if (offer.type !== 'offer') throw new TypeError('expected an offer');
    const id = randomToken();
    const pair = await encodePairOffer(identity, { hostKey, name, offer });
    let settle!: (answer: SignalDescription) => void;
    const answered = new Promise<SignalDescription>((resolve) => { settle = resolve; });
    const joined = this.#join(userId, { kind: 'member', name, key: identity.publicKey }, identity.publicKey, {
      answer: (payload) => {
        const parsed = answerMessage.safeParse(payload);
        // Only the owner's host and this member can use the channel; still, only an answer for this request and this device is considered.
        // A forged one fails later, when the host's signature does not match the fingerprint in it.
        if (!parsed.success || parsed.data.id !== id || parsed.data.to !== identity.publicKey) return;
        try { fingerprintFromSdp(parsed.data.sdp); } catch { return; }
        settle({ type: 'answer', sdp: parsed.data.sdp });
      },
    }, onPresence);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resend: ReturnType<typeof setInterval> | undefined;
    try {
      await joined.ready;
      const send = () => joined.channel.send({ type: 'broadcast', event: 'offer', payload: { id, pair } });
      await send();
      // The host joins a new member's channel on its next directory refresh, so the same offer is repeated until it is answered.
      resend = setInterval(() => { void send().catch(() => undefined); }, this.#options.resendMs ?? 4000);
      return await Promise.race([
        answered,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The receiver did not answer. It may be offline, or sharing may be off.')), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); clearInterval(resend); joined.close(); }
  }

  /**
   * Host side. Listens on the channel of every member passed to `setMembers` (the account directory's list, refreshed by the caller)
   * and on no other. An offer is handed to `handler` with the account of the channel it arrived on.
   */
  listen(handler: (offer: SignalDescription, from?: SignalSender) => Promise<SignalDescription>): () => void {
    const { hostKey, name = 'Receiver', onError } = this.#options;
    const seen = new Set<string>();
    const pending = new Map<string, number>();
    this.#hostStopped = false;
    this.#onOffer = (user, payload) => {
      const message = offerMessage.safeParse(payload);
      const joined = this.#hostChannels.get(user);
      if (!message.success || !joined || seen.has(message.data.id) || (pending.get(user) ?? 0) >= maxPending || this.#hostStopped) return;
      seen.add(message.data.id);
      if (seen.size > maxSeen) seen.delete(seen.values().next().value!);
      pending.set(user, (pending.get(user) ?? 0) + 1);
      void (async () => {
        // The device signed this offer for this host; whether it holds the key for this account is for the handler to decide.
        const pairOffer = await decodePairOffer(message.data.pair, hostKey);
        const answer = await handler(pairOffer.offer, { clientKey: pairOffer.clientKey, name: pairOffer.name, userId: user });
        if (this.#hostStopped || answer.type !== 'answer') return;
        await joined.channel.send({ type: 'broadcast', event: 'answer', payload: { id: message.data.id, to: pairOffer.clientKey, sdp: answer.sdp } });
      })().catch((error: unknown) => { if (error instanceof Error && !(error instanceof TypeError)) onError?.(error); })
        .finally(() => { pending.set(user, Math.max(0, (pending.get(user) ?? 1) - 1)); });
    };
    this.setMembers([...this.#hostChannels.keys()]);
    return () => {
      this.#hostStopped = true;
      for (const joined of this.#hostChannels.values()) joined.close();
      this.#hostChannels.clear();
      this.#onOffer = undefined;
      this.#publish();
    };
  }

  #publish() {
    this.#options.onPresence?.([...this.#hostChannels.values()].flatMap((joined) => joined.entries));
  }

  /** The accounts whose channels the host serves. Channels of accounts that left are closed. */
  setMembers(userIds: readonly string[]) {
    const { hostKey, name = 'Receiver' } = this.#options;
    const wanted = new Set(userIds.filter((id) => uuid.test(id)).slice(0, maxChannels));
    for (const [user, joined] of this.#hostChannels) {
      if (!wanted.has(user)) { joined.close(); this.#hostChannels.delete(user); }
    }
    if (this.#hostStopped || !this.#onOffer) return;
    for (const user of wanted) {
      if (this.#hostChannels.has(user)) continue;
      const joined = { ...this.#join(user, { kind: 'host', name, key: hostKey }, hostKey, { offer: (payload) => this.#onOffer?.(user, payload) }, (entries) => {
        const own = this.#hostChannels.get(user);
        if (own) { own.entries = entries; this.#publish(); }
      }), entries: [] as PresenceEntry[] };
      this.#hostChannels.set(user, joined);
    }
    this.#publish();
  }
}