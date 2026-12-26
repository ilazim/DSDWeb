// SPDX-License-Identifier: GPL-3.0-or-later
import type { RemoteRelayCredentials } from '@dsdweb/sync';

export const relayEnabled = import.meta.env.VITE_DSDWEB_RELAY === 'on';

const turnUrl = /^turn:([a-z0-9.-]+):([1-9]\d{0,4})\?transport=udp$/;
const turnsUrl = /^turns:([a-z0-9.-]+):([1-9]\d{0,4})\?transport=tcp$/;

/** TURN is optional. A slow or unavailable issuer must still leave time for direct signaling. */
export async function optionalRelay(load: (signal: AbortSignal) => Promise<RemoteRelayCredentials | null>, signal: AbortSignal): Promise<RTCIceServer | undefined> {
  signal.throwIfAborted();
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  const relay = await load(bounded).catch(() => null);
  signal.throwIfAborted();
  if (!relay || !Array.isArray(relay.urls) || relay.urls.length !== 2) return;

  const udp = typeof relay.urls[0] === 'string' && turnUrl.exec(relay.urls[0]);
  const tls = typeof relay.urls[1] === 'string' && turnsUrl.exec(relay.urls[1]);
  if (!udp || !tls || udp[1] !== tls[1] || Number(udp[2]) > 65535 || Number(tls[2]) > 65535) return;
  if (typeof relay.username !== 'string' || !/^\d{1,12}:[a-f0-9]{64}$/.test(relay.username)
    || typeof relay.credential !== 'string' || !/^[A-Za-z0-9+/]{27}=$/.test(relay.credential)) return;

  return { urls: relay.urls, username: relay.username, credential: relay.credential };
}
