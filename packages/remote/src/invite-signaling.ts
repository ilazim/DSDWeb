// SPDX-License-Identifier: GPL-3.0-or-later
import { fingerprintFromSdp } from './channel';
import { RemoteError } from './client';
import { inviteGrantId } from './directory';
import { randomToken } from './encoding';
import type { Identity } from './identity';
import { decodePairOffer, encodePairOffer } from './pairing';
import type { SignalDescription, SignalingAdapter } from './signaling';

interface InviteClientMailbox {
  sendOffer(id: string, description: string, signal?: AbortSignal): Promise<void>;
  takeAnswer(id: string, signal?: AbortSignal): Promise<string | null>;
  presence?(signal?: AbortSignal): Promise<boolean | null>;
}

interface InviteHostMailbox {
  takeOffers(): Promise<{ request_id: string; grant_id: string; device_key: string; description: string }[]>;
  sendAnswer(id: string, description: string): Promise<void>;
}

type Options = { hostKey: string; pollMs?: number; timeoutMs?: number } & (
  { identity: Identity; name: string; mailbox: InviteClientMailbox } |
  { mailbox: InviteHostMailbox; onError?: (error: unknown) => void }
);

/** Polls a private, short-lived mailbox. Identities are verified before answering and again on the WebRTC link. */
export class InviteSignaling implements SignalingAdapter {
  constructor(private readonly options: Options) {}

  async offer(offer: SignalDescription, signal?: AbortSignal): Promise<SignalDescription> {
    const options = this.options;
    if (!('identity' in options)) throw new Error('This adapter has no client side.');
    const { identity, hostKey, name, mailbox, pollMs = 1000, timeoutMs = 35_000 } = options;
    const request = randomToken();
    const description = await encodePairOffer(identity, { hostKey, name, offer, inviteId: request });
    signal?.throwIfAborted();
    await mailbox.sendOffer(request, description, signal);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const answer = await mailbox.takeAnswer(request, signal);
      if (answer) {
        fingerprintFromSdp(answer);
        return { type: 'answer', sdp: answer };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    signal?.throwIfAborted();
    const online = await mailbox.presence?.(signal).catch(() => undefined);
    if (online === null) throw new RemoteError('denied', 'Invite access is no longer available. Ask the owner for a new invite.');
    throw new RemoteError('timeout', online === true ? 'The receiver is online but did not answer this device.'
      : 'The receiver did not answer. It may be offline, or sharing may be off.');
  }

  listen(handler: Parameters<SignalingAdapter['listen']>[0]): () => void {
    const options = this.options;
    if ('identity' in options) throw new Error('This adapter has no host side.');
    const { mailbox, hostKey, pollMs = 2000, onError } = options;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const offers = await mailbox.takeOffers();
        if (stopped) return;
        const results = await Promise.allSettled(offers.map(async (request) => {
          const pair = await decodePairOffer(request.description, hostKey).catch(() => undefined);
          if (stopped || !pair || pair.clientKey !== request.device_key || pair.inviteId !== request.request_id) return;
          const answer = await handler(pair.offer, { clientKey: pair.clientKey, name: pair.name, userId: inviteGrantId(request.grant_id) });
          if (!stopped && answer.type === 'answer') await mailbox.sendAnswer(request.request_id, answer.sdp);
        }));
        for (const result of results) if (!stopped && result.status === 'rejected') onError?.(result.reason);
      } catch (error) {
        if (!stopped) onError?.(error);
      } finally {
        if (!stopped) timer = setTimeout(() => { void poll(); }, pollMs);
      }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }
}
