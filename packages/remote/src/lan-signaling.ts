// SPDX-License-Identifier: GPL-3.0-or-later
import { lanPairingEndpoint } from './invite';
import { encodePairOffer } from './pairing';
import { decodeSignal, type SignalDescription, type SignalingAdapter } from './signaling';
import type { Identity } from './identity';

export function lanClientSignaling(endpoint: string, identity: Identity, hostKey: string, name: string, inviteId?: string): SignalingAdapter {
  const base = `${lanPairingEndpoint(endpoint)}/lan-pair`;
  return {
    async offer(offer: SignalDescription) {
      const code = await encodePairOffer(identity, { hostKey, name, inviteId, offer });
      let response: Response;
      try {
        response = await fetch(`${base}/offer`, { method: 'POST', body: code, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      } catch {
        throw new Error('Cannot reach the receiver’s LAN pairing bridge. Check the network and allow local network access if prompted.');
      }
      if (!response.ok) throw new Error(response.status === 403 ? 'The receiver refused this invite or device.' : 'The receiver did not answer. Check that sharing is on.');
      return decodeSignal(await response.text());
    },
    listen() { throw new Error('This adapter has no host side.'); },
  };
}

/** Moves signed requests to the host. The bridge token is never part of a guest invite. */
export function serveLanMailbox(endpoint: string, token: string, answer: (code: string) => Promise<string>, onError: (error?: string) => void) {
  const base = `${lanPairingEndpoint(endpoint)}/lan-pair`;
  const headers = { Authorization: `Bearer ${token}` };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = (path: string, init?: RequestInit) => fetch(base + path, {
    ...init, headers, redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
  });
  const poll = async () => {
    try {
      const response = await request('/offers', { method: 'POST' });
      if (!response.ok) throw new Error(response.status === 401 ? 'The LAN pairing bridge rejected the host token.' : 'The LAN pairing bridge is unavailable.');
      const offers: { id: string; code: string }[] = await response.json();
      if (abort.signal.aborted) return;
      onError();
      await Promise.all(offers.map(async ({ id, code }) => {
        const body = await answer(code).catch(() => '');
        if (!abort.signal.aborted) await request(`/answer/${encodeURIComponent(id)}`, { method: 'POST', body });
      }));
    } catch (error) {
      if (!abort.signal.aborted) onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!abort.signal.aborted) timer = setTimeout(poll, 500);
    }
  };
  void poll();
  return () => { abort.abort(); clearTimeout(timer); };
}
