// SPDX-License-Identifier: GPL-3.0-or-later
import { limits } from './protocol';

/** The part of a data channel the session code uses, so tests can run without WebRTC. */
export interface Channel {
  readonly open: boolean;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(): void;
  onMessage(listener: (data: unknown) => void): void;
  onClose(listener: () => void): void;
}

/** What the session code needs from a connected peer pair. */
export interface Link {
  reliable: Channel;
  /** Unreliable, unordered channel for spectrum; absent when the peer did not open one. */
  spectrum?: Channel;
  /** Normalized DTLS fingerprint of this side's certificate, from its own SDP. */
  localFingerprint: string;
  /** Normalized DTLS fingerprint of the peer's certificate, from the SDP it sent. */
  remoteFingerprint: string;
  close(): void;
  /** The WebRTC connection under the channels, when there is one. Audio tracks are negotiated on it. */
  peer?: RTCPeerConnection;
}

const wrapped = new WeakMap<RTCDataChannel, Channel>();
const maxEarly = 64;

/**
 * Wraps a data channel. Call it as soon as the channel exists: messages that arrive before the first `onMessage` listener
 * is added are kept and delivered to it, so a peer that speaks first (the client's hello) is never lost while the other side
 * is still waiting for its second channel. Wrapping the same channel again returns the same wrapper.
 */
export function wrapDataChannel(channel: RTCDataChannel): Channel {
  const known = wrapped.get(channel);
  if (known) return known;
  const messages: ((data: unknown) => void)[] = [];
  const closers: (() => void)[] = [];
  const early: string[] = [];
  // Cap both the number of frames and the total retained text before the session can validate it.
  let earlyLength = 0;
  channel.addEventListener('message', (event) => {
    const data: unknown = event.data;
    if (messages.length && !early.length) messages.forEach((listener) => listener(data));
    else if (typeof data === 'string' && early.length < maxEarly && earlyLength + data.length <= limits.reliableBytes) {
      early.push(data);
      earlyLength += data.length;
    }
  });
  channel.addEventListener('close', () => closers.forEach((listener) => listener()));
  const result: Channel = {
    get open() { return channel.readyState === 'open'; },
    get bufferedAmount() { return channel.bufferedAmount; },
    send: (data) => channel.send(data),
    close: () => channel.close(),
    onMessage: (listener) => {
      messages.push(listener);
      if (early.length) queueMicrotask(() => {
        earlyLength = 0;
        for (const data of early.splice(0)) messages.forEach((each) => each(data));
      });
    },
    onClose: (listener) => { closers.push(listener); },
  };
  wrapped.set(channel, result);
  return result;
}

/** SDP fingerprint lines, normalized to lowercase hex without colons. Fails unless exactly one distinct sha-256 value is present. */
export function fingerprintFromSdp(sdp: string): string {
  const found = new Set<string>();
  for (const line of sdp.split(/\r?\n/)) {
    const match = /^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)$/.exec(line);
    if (!match) continue;
    if (match[1]!.toLowerCase() !== 'sha-256') throw new Error('unsupported fingerprint algorithm');
    found.add(match[2]!.replaceAll(':', '').toLowerCase());
  }
  const [only, ...rest] = found;
  if (!only || rest.length || only.length !== 64) throw new Error('SDP must carry exactly one sha-256 fingerprint');
  return only;
}
