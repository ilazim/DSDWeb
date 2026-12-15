// SPDX-License-Identifier: GPL-3.0-or-later
import type { Channel, Link } from './channel';

class FakeChannel implements Channel {
  open = true;
  bufferedAmount = 0;
  peer?: FakeChannel;
  sent: string[] = [];
  #messages: ((data: unknown) => void)[] = [];
  #closers: (() => void)[] = [];
  /** When set, receives every outgoing message instead of the peer (to tamper with or hold it). */
  tap?: (data: string) => string | undefined;

  send(data: string) {
    this.sent.push(data);
    const out = this.tap ? this.tap(data) : data;
    if (out === undefined) return;
    const peer = this.peer;
    queueMicrotask(() => peer?.open && peer.#messages.forEach((listener) => listener(out)));
  }
  deliver(data: unknown) { this.#messages.forEach((listener) => listener(data)); }
  close() {
    if (!this.open) return;
    this.open = false;
    this.#closers.forEach((listener) => listener());
    this.peer?.close();
  }
  onMessage(listener: (data: unknown) => void) { this.#messages.push(listener); }
  onClose(listener: () => void) { this.#closers.push(listener); }
}

export type TestChannel = FakeChannel;

/** Two connected in-memory links with matching DTLS fingerprints, for tests that run without WebRTC. */
export function linkPair(fingerprints = { host: 'a'.repeat(64), client: 'b'.repeat(64) }) {
  const pair = () => [new FakeChannel(), new FakeChannel()] as const;
  const [hostReliable, clientReliable] = pair();
  const [hostSpectrum, clientSpectrum] = pair();
  hostReliable.peer = clientReliable; clientReliable.peer = hostReliable;
  hostSpectrum.peer = clientSpectrum; clientSpectrum.peer = hostSpectrum;
  const close = () => { hostReliable.close(); hostSpectrum.close(); };
  const host: Link & { reliable: FakeChannel; spectrum: FakeChannel } = {
    reliable: hostReliable, spectrum: hostSpectrum, localFingerprint: fingerprints.host, remoteFingerprint: fingerprints.client, close,
  };
  const client: Link & { reliable: FakeChannel; spectrum: FakeChannel } = {
    reliable: clientReliable, spectrum: clientSpectrum, localFingerprint: fingerprints.client, remoteFingerprint: fingerprints.host, close,
  };
  return { host, client };
}
