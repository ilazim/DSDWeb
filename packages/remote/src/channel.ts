// SPDX-License-Identifier: GPL-3.0-or-later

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

export function wrapDataChannel(channel: RTCDataChannel): Channel {
  const messages: ((data: unknown) => void)[] = [];
  const closers: (() => void)[] = [];
  channel.addEventListener('message', (event) => messages.forEach((listener) => listener(event.data)));
  channel.addEventListener('close', () => closers.forEach((listener) => listener()));
  return {
    get open() { return channel.readyState === 'open'; },
    get bufferedAmount() { return channel.bufferedAmount; },
    send: (data) => channel.send(data),
    close: () => channel.close(),
    onMessage: (listener) => { messages.push(listener); },
    onClose: (listener) => { closers.push(listener); },
  };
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
