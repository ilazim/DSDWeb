// SPDX-License-Identifier: GPL-3.0-or-later
import { decodeSignal, encodePairOffer, hostedPairingId, randomToken, RemoteError, serveHostedReceiverMailbox,
  type HostService, type Identity, type SignalDescription, type SignalingAdapter } from '@dsdweb/remote';
import { InviteMailboxError, type ReceiverGuestMailbox, type ReceiverHostMailbox } from '@dsdweb/sync';
import { optionalRelay, relayEnabled } from './remote-relay';

const requestSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(5000)]);
const denied = () => new RemoteError('denied', 'The receiver refused this invite or device.');

function mailboxFailure(error: unknown) {
  if (error instanceof InviteMailboxError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)) {
    return new RemoteError('timeout', 'The receiver did not answer over internet signaling.');
  }
  if (error instanceof InviteMailboxError) return new RemoteError('denied', 'Internet signaling refused the connection request.');
  return error;
}

async function pause(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 500);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** A direct answer grants a short-lived, attempt-scoped relay lookup, used only if its ICE route fails. */
export function hostedGuest(mailbox: ReceiverGuestMailbox, receiver: string, inviteId: string, hostKey: string, name: string) {
  let receipt: { id: string; credential: string } | undefined;
  let relayAttempt: typeof receipt;
  const cancel = (id: string | null, credential: string) => mailbox.cancel(id, credential, AbortSignal.timeout(2000)).catch(() => undefined);
  return {
    signaling(identity: Identity, useRelay: boolean): SignalingAdapter {
      return {
        async offer(offer: SignalDescription, signal = AbortSignal.timeout(35_000)) {
          const credential = randomToken(32);
          let id: string | null = null;
          let answered = false;
          try {
            signal = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
            const opened = await mailbox.open(credential, useRelay, requestSignal(signal));
            signal.throwIfAborted();
            if (!opened) throw denied();
            if ('busy' in opened) throw new RemoteError('busy', 'Internet signaling is busy. Try again in a moment.');
            id = opened.id;
            const attempt = { id, credential };
            const binding = await hostedPairingId(inviteId, receiver, id, useRelay);
            const description = await encodePairOffer(identity, { hostKey, name, offer, inviteId: binding });
            signal.throwIfAborted();
            if (!await mailbox.submit(attempt, description, requestSignal(signal))) throw denied();
            for (;;) {
              const result = await mailbox.answer(attempt, requestSignal(signal));
              signal.throwIfAborted();
              if (!result || result.state === 'denied' || result.state === 'cancelled') throw denied();
              if (result.state === 'answered') {
                const answer = await decodeSignal(result.answer);
                signal.throwIfAborted();
                if (answer.type !== 'answer') throw new RemoteError('bad_message', 'Invalid receiver answer.');
                if (!useRelay) receipt = attempt;
                else relayAttempt = attempt;
                answered = true;
                return answer;
              }
              await pause(signal);
            }
          } catch (error) { throw mailboxFailure(error); }
          finally { if (!answered) void cancel(id, credential); }
        },
        listen() { throw new Error('This adapter has no host side.'); },
      };
    },
    relay(signal: AbortSignal) {
      const attempt = receipt;
      return attempt ? optionalRelay((bounded) => mailbox.relay(attempt, bounded), signal) : Promise.resolve(undefined);
    },
    release() {
      for (const attempt of [receipt, relayAttempt]) if (attempt) void cancel(attempt.id, attempt.credential);
      receipt = undefined;
      relayAttempt = undefined;
    },
  };
}

export function serveReceiverMailbox(service: HostService, receiver: string, mailbox: ReceiverHostMailbox,
  onStatus: (available: boolean) => void, issuing: boolean) {
  return serveHostedReceiverMailbox(service, receiver, mailbox, {
    onStatus, issuing,
    relay: relayEnabled ? (id, digest, scope, expires, signal) =>
      optionalRelay((bounded) => mailbox.relay(id, digest, scope, expires, bounded), signal) : undefined,
  });
}
