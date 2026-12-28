// SPDX-License-Identifier: GPL-3.0-or-later
import { inviteTokenHash } from './device-claim';
import type { HostService } from './host-service';

export interface HostedReceiverOffer {
  id: string;
  invite_digest: string;
  offer: string;
  relay: boolean;
}

/** The polling operations of an already receiver/owner-scoped mailbox adapter. */
export interface HostedReceiverMailbox {
  takeOffers(signal: AbortSignal, limit: number): Promise<readonly HostedReceiverOffer[]>;
  revoke(digest: string, signal: AbortSignal): Promise<void>;
  active(id: string, digest: string, signal: AbortSignal): Promise<boolean>;
  answered(id: string, digest: string, signal: AbortSignal): Promise<boolean>;
  finish(id: string, digest: string, answer: string | null, memberScope: string | null, expires: number | undefined,
    signal: AbortSignal): Promise<boolean>;
}

export interface HostedReceiverOptions {
  onStatus(available: boolean): void;
  /** Poll while issuing is available even before the first hosted invite exists. */
  issuing: boolean;
  /** Omit to reject relay offers before admission. Only called for an authorized relay attempt. */
  relay?(id: string, digest: string, memberScope: string, expires: number | undefined, signal: AbortSignal): Promise<RTCIceServer | undefined>;
}

const requestSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(5000)]);
const memberScope = (digest: string, key: string) => inviteTokenHash(`${digest}:${key}`);
const batchSize = 8;

/** Poll the hosted mailbox, with signed admission and revocation owned by HostService. Returns a stop function. */
export function serveHostedReceiverMailbox(service: HostService, receiver: string, mailbox: HostedReceiverMailbox,
  { onStatus, issuing, relay: lookupRelay }: HostedReceiverOptions): () => void {
  const stop = new AbortController();
  const { signal } = stop;
  let pending = 0;
  let timer: ReturnType<typeof setTimeout>;
  const poll = async () => {
    let listening = service.enabled;
    try {
      const revoked = await service.invites.pendingMailboxRevokes(receiver);
      for (const [, digest] of revoked.slice(0, batchSize)) {
        signal.throwIfAborted();
        await mailbox.revoke(digest, requestSignal(signal));
        await service.invites.clearMailboxRevoke(receiver, digest);
      }
      listening = service.enabled && (issuing || await service.invites.hasHostedInvite(receiver));
      signal.throwIfAborted();
      if (!listening) return;
      const offers = await mailbox.takeOffers(requestSignal(signal), Math.max(0, batchSize - pending));
      signal.throwIfAborted();
      onStatus(true);
      for (const { id, invite_digest: digest, offer, relay } of offers) {
        const finish = (answer: string | null, scope: string | null, expires?: number) =>
          mailbox.finish(id, digest, answer, scope, expires, requestSignal(signal));
        pending++;
        void (async () => {
          signal.throwIfAborted();
          if (relay && !lookupRelay) { await finish(null, null); return; }
          const inviteId = await service.invites.hostedId(receiver, digest);
          signal.throwIfAborted();
          if (!inviteId) { await finish(null, null); return; }
          await service.answerHostedInvite(offer, receiver, {
            attempt: id, inviteId, useRelay: relay, signal,
            active: () => mailbox.active(id, digest, requestSignal(signal)),
            publish: async (answer, member) => finish(answer, await memberScope(digest, member.clientKey), member.expiresAt),
            answered: () => mailbox.answered(id, digest, requestSignal(signal)),
            relay: relay && lookupRelay ? async (member) => {
              const scope = await memberScope(digest, member.clientKey);
              return lookupRelay(id, digest, scope, member.expiresAt, signal);
            } : undefined,
          });
        })().catch(async () => {
          if (!signal.aborted) await finish(null, null).catch(() => undefined);
        }).finally(() => { pending--; });
      }
    } catch { if (!signal.aborted) onStatus(false); }
    finally { if (!signal.aborted) timer = setTimeout(poll, listening ? 500 : 5000); }
  };
  void poll();
  return () => { stop.abort(); clearTimeout(timer); };
}
