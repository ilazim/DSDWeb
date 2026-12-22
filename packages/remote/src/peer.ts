// SPDX-License-Identifier: GPL-3.0-or-later
import { fingerprintFromSdp, wrapDataChannel, type Link } from './channel';
import { RemoteError } from './client';
import type { SignalDescription } from './signaling';

export const reliableLabel = 'live';
export const spectrumLabel = 'spectrum';

export interface PeerOptions {
  rtcConfig?: RTCConfiguration;
  /** Optional TURN alongside direct candidates. If the browser rejects it, use rtcConfig alone. */
  relayServer?: RTCIceServer;
  /** Replaces `new RTCPeerConnection(config)`, for tests or another WebRTC implementation. */
  createPeer?: (config?: RTCConfiguration) => RTCPeerConnection;
  /** Fails if the channels are not open this long after the descriptions were exchanged. */
  timeoutMs?: number;
}

/** Discover a direct route when the browsers are on different networks. */
export const internetRtcConfig: RTCConfiguration = { iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] };

function newPeer({ rtcConfig, relayServer, createPeer = (config) => new RTCPeerConnection(config) }: PeerOptions) {
  if (relayServer) {
    try {
      const pc = createPeer({ ...rtcConfig, iceServers: [...(rtcConfig?.iceServers ?? []), relayServer] });
      return { pc, gatherMs: 5000 };
    } catch { /* Optional relay configuration must not prevent a direct attempt. */ }
  }
  return { pc: createPeer(rtcConfig), gatherMs: 3000 };
}

function gathered(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    // On timeout, send any candidates gathered so far; a stalled TURN server must not block signaling.
    const finish = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function toLink(pc: RTCPeerConnection, channels: { reliable: RTCDataChannel; spectrum?: RTCDataChannel }): Link {
  const local = pc.localDescription?.sdp;
  const remote = pc.remoteDescription?.sdp;
  if (!local || !remote) throw new Error('Missing session description');
  return {
    reliable: wrapDataChannel(channels.reliable),
    spectrum: channels.spectrum && wrapDataChannel(channels.spectrum),
    localFingerprint: fingerprintFromSdp(local),
    remoteFingerprint: fingerprintFromSdp(remote),
    close: () => pc.close(),
    peer: pc,
  };
}

function whenOpen(channel: RTCDataChannel, pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (channel.readyState === 'open') return Promise.resolve();
  if (pc.connectionState === 'closed' || pc.connectionState === 'failed') return Promise.reject(new RemoteError('closed', 'Connection failed'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new RemoteError('timeout', 'Connection timed out')), timeoutMs);
    channel.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { clearTimeout(timer); reject(new RemoteError('closed', 'Connection failed')); }
    });
  });
}

export interface ClientOffer {
  offer: SignalDescription;
  /** Takes the host's answer and resolves with the open link. Closes the peer connection on failure. */
  complete(answer: SignalDescription): Promise<Link>;
  cancel(): void;
}

/** Client side: a reliable channel for live data and control, and an unreliable one for spectrum. */
export async function createClientOffer(options: PeerOptions = {}): Promise<ClientOffer> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const { pc, gatherMs } = newPeer(options);
  try {
    const reliable = pc.createDataChannel(reliableLabel, { ordered: true });
    const spectrum = pc.createDataChannel(spectrumLabel, { ordered: false, maxRetransmits: 0 });
    wrapDataChannel(reliable);
    wrapDataChannel(spectrum);
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc, gatherMs);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error('No offer');
    return {
      offer: { type: 'offer', sdp },
      cancel: () => pc.close(),
      async complete(answer) {
        try {
          if (answer.type !== 'answer') throw new TypeError('expected an answer');
          fingerprintFromSdp(answer.sdp);
          await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
          await Promise.all([whenOpen(reliable, pc, timeoutMs), whenOpen(spectrum, pc, timeoutMs)]);
          return toLink(pc, { reliable, spectrum });
        } catch (error) { pc.close(); throw error; }
      },
    };
  } catch (error) { pc.close(); throw error; }
}

export interface HostAnswer {
  answer: SignalDescription;
  /** Resolves with the open link; rejects if the client never connects. */
  link: Promise<Link>;
  cancel(): void;
}

/** Host side: answers one offer. Only the two expected channel labels are accepted; others are closed. */
export async function acceptOffer(offer: SignalDescription, options: PeerOptions = {}): Promise<HostAnswer> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (offer.type !== 'offer') throw new TypeError('expected an offer');
  fingerprintFromSdp(offer.sdp);
  const { pc, gatherMs } = newPeer(options);
  try {
    const channels: { reliable?: RTCDataChannel; spectrum?: RTCDataChannel } = {};
    const link = new Promise<Link>((resolve, reject) => {
      const timer = setTimeout(() => { pc.close(); reject(new Error('Connection timed out')); }, timeoutMs + gatherMs);
      const check = () => {
        if (!channels.reliable || !channels.spectrum) return;
        Promise.all([whenOpen(channels.reliable, pc, timeoutMs), whenOpen(channels.spectrum, pc, timeoutMs)])
          .then(() => { clearTimeout(timer); resolve(toLink(pc, { reliable: channels.reliable!, spectrum: channels.spectrum })); },
            (error) => { clearTimeout(timer); pc.close(); reject(error); });
      };
      pc.addEventListener('datachannel', ({ channel }) => {
        if (channel.label === reliableLabel && !channels.reliable) channels.reliable = channel;
        else if (channel.label === spectrumLabel && !channels.spectrum) channels.spectrum = channel;
        else { channel.close(); return; }
        // Listen from now on: the client sends its hello as soon as its side is open, possibly before the second channel has arrived here.
        wrapDataChannel(channel);
        check();
      });
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { clearTimeout(timer); reject(new Error('Connection failed')); }
      });
    });
    link.catch(() => undefined);
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc, gatherMs);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error('No answer');
    return { answer: { type: 'answer', sdp }, link, cancel: () => pc.close() };
  } catch (error) { pc.close(); throw error; }
}
