// SPDX-License-Identifier: GPL-3.0-or-later

export type ConnectionType = 'host' | 'srflx' | 'relay' | 'unknown';

/** What the host measures on one client's WebRTC connection. */
export interface PeerStats {
  /** How the media and data travel: a direct host candidate, through the NAT (srflx, prflx) or through the TURN relay. */
  connection: ConnectionType;
  rttMs?: number;
  /** Opus bitrate the host sends to this client, in kb/s, from the change in bytes since the last sample. */
  audioKbps?: number;
  audioBytes?: number;
  at: number;
}

const rank: Record<string, ConnectionType> = { host: 'host', srflx: 'srflx', prflx: 'srflx', relay: 'relay' };

/**
 * Reads the selected candidate pair and the outgoing audio from a `getStats()` report. A pair with a relay on either end is
 * `relay`; one with a reflexive address on either end is `srflx`; otherwise `host`.
 */
export function summarizePeerStats(report: ReadonlyMap<string, Record<string, unknown>> | Iterable<[string, Record<string, unknown>]>, previous: PeerStats | undefined, at: number): PeerStats {
  const stats = new Map(report);
  let pair: Record<string, unknown> | undefined;
  for (const stat of stats.values()) {
    if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') pair = stats.get(stat.selectedCandidatePairId) ?? pair;
  }
  if (!pair) for (const stat of stats.values()) if (stat.type === 'candidate-pair' && (stat.selected === true || (stat.nominated === true && stat.state === 'succeeded'))) pair = stat;
  let connection: ConnectionType = 'unknown';
  let rttMs: number | undefined;
  if (pair) {
    const kinds = [stats.get(String(pair.localCandidateId)), stats.get(String(pair.remoteCandidateId))].map((candidate) => rank[String(candidate?.candidateType)]);
    connection = kinds.includes('relay') ? 'relay' : kinds.includes('srflx') ? 'srflx' : kinds.includes('host') ? 'host' : 'unknown';
    if (typeof pair.currentRoundTripTime === 'number') rttMs = Math.round(pair.currentRoundTripTime * 1000);
  }
  let audioBytes: number | undefined;
  for (const stat of stats.values()) if (stat.type === 'outbound-rtp' && stat.kind === 'audio' && typeof stat.bytesSent === 'number') audioBytes = (audioBytes ?? 0) + stat.bytesSent;
  let audioKbps: number | undefined;
  if (audioBytes !== undefined && previous?.audioBytes !== undefined && at > previous.at && audioBytes >= previous.audioBytes) {
    audioKbps = Math.round(((audioBytes - previous.audioBytes) * 8) / (at - previous.at));
  }
  return { connection, ...(rttMs === undefined ? {} : { rttMs }), ...(audioKbps === undefined ? {} : { audioKbps }), ...(audioBytes === undefined ? {} : { audioBytes }), at };
}

/** A hidden tab with timers running more than this late is treated as throttled. */
export const throttleLagMs = 400;

/**
 * Measures timer lag with one 100 ms interval. The cost is a handful of arithmetic operations ten times a second.
 * `worst` is the largest lag seen since the last `take()`.
 */
export function lagMonitor(now: () => number = () => performance.now(), every = 100, timers: { set: typeof setInterval; clear: typeof clearInterval } = { set: setInterval, clear: clearInterval }) {
  let last = now();
  let worst = 0;
  const timer = timers.set(() => {
    const at = now();
    worst = Math.max(worst, Math.max(0, at - last - every));
    last = at;
  }, every);
  return {
    take(): number { const value = worst; worst = 0; return Math.round(value); },
    stop() { timers.clear(timer); },
  };
}
