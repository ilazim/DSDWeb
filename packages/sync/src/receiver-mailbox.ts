// SPDX-License-Identifier: GPL-3.0-or-later
import type { SupabaseClient } from '@supabase/supabase-js';
import { checkMailbox, type RemoteRelayCredentials } from './remote-directory';

interface ReceiverOffer { id: string; invite_digest: string; relay: boolean; offer: string }
interface Attempt { id: string; credential: string }
type AttemptResult = { id: string } | { busy: true } | null;
type AnswerResult = { state: 'open' | 'queued' | 'claimed' | 'denied' | 'cancelled'; answer: null }
  | { state: 'answered'; answer: string } | null;

export function createReceiverMailbox(client: SupabaseClient) {
  return {
    forHost(receiver: string, ownerCredential: string, hostKey: string) {
      const scope = { receiver, owner_credential: ownerCredential };
      return {
        async publish(digest: string, expires: number | null, signal: AbortSignal): Promise<boolean> {
          return checkMailbox(await client.rpc('remote_receiver_publish', {
            ...scope, host_key: hostKey, invite_digest: digest, valid_until: expires === null ? null : new Date(expires).toISOString(),
          }).abortSignal(signal));
        },
        async revoke(digest: string, signal: AbortSignal): Promise<void> {
          checkMailbox(await client.rpc('remote_receiver_revoke', { ...scope, invite_digest: digest }).abortSignal(signal));
        },
        async takeOffers(signal: AbortSignal, limit: number): Promise<ReceiverOffer[]> {
          return checkMailbox(await client.rpc('remote_receiver_take_offers', { ...scope, batch_limit: limit }).abortSignal(signal));
        },
        async active(id: string, digest: string, signal: AbortSignal): Promise<boolean> {
          return checkMailbox(await client.rpc('remote_receiver_claim_active', { ...scope, attempt: id, invite_digest: digest, answered: false }).abortSignal(signal));
        },
        async answered(id: string, digest: string, signal: AbortSignal): Promise<boolean> {
          return checkMailbox(await client.rpc('remote_receiver_claim_active', { ...scope, attempt: id, invite_digest: digest, answered: true }).abortSignal(signal));
        },
        async finish(id: string, digest: string, answer: string | null, memberScope: string | null, expires: number | undefined,
          signal: AbortSignal): Promise<boolean> {
          return checkMailbox(await client.rpc('remote_receiver_finish', {
            ...scope, attempt: id, invite_digest: digest, description: answer, member_scope: memberScope,
            member_deadline: expires === undefined ? null : new Date(expires).toISOString(),
          }).abortSignal(signal));
        },
        async relay(id: string, digest: string, memberScope: string, expires: number | undefined, signal: AbortSignal): Promise<RemoteRelayCredentials | null> {
          return checkMailbox(await client.rpc('remote_receiver_host_relay', {
            ...scope, attempt: id, invite_digest: digest, member_scope: memberScope,
            member_deadline: expires === undefined ? null : new Date(expires).toISOString(),
          }).abortSignal(signal));
        },
      };
    },
    forGuest(receiver: string, hostKey: string, token: string) {
      const scope = ({ id, credential }: Attempt) => ({ receiver, attempt: id, credential });
      return {
        async open(credential: string, relay: boolean, signal: AbortSignal): Promise<AttemptResult> {
          return checkMailbox(await client.rpc('remote_receiver_open_attempt', {
            receiver, host_key: hostKey, invite_token: token, credential, use_relay: relay,
          }).abortSignal(signal));
        },
        async submit(attempt: Attempt, offer: string, signal: AbortSignal): Promise<boolean> {
          return checkMailbox(await client.rpc('remote_receiver_submit_offer', { ...scope(attempt), description: offer }).abortSignal(signal));
        },
        async answer(attempt: Attempt, signal: AbortSignal): Promise<AnswerResult> {
          return checkMailbox(await client.rpc('remote_receiver_read_answer', scope(attempt)).abortSignal(signal));
        },
        async cancel(id: string | null, credential: string, signal: AbortSignal): Promise<void> {
          checkMailbox(await client.rpc('remote_receiver_cancel', { receiver, attempt: id, credential }).abortSignal(signal));
        },
        async relay(attempt: Attempt, signal: AbortSignal): Promise<RemoteRelayCredentials | null> {
          return checkMailbox(await client.rpc('remote_receiver_guest_relay', scope(attempt)).abortSignal(signal));
        },
      };
    },
  };
}

export type ReceiverHostMailbox = ReturnType<ReturnType<typeof createReceiverMailbox>['forHost']>;
export type ReceiverGuestMailbox = ReturnType<ReturnType<typeof createReceiverMailbox>['forGuest']>;
