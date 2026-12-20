// SPDX-License-Identifier: GPL-3.0-or-later

export const opusBitrate = 32_000;

/** Asks the Opus encoder for mono, DTX (silence costs almost nothing) and a 32 kb/s cap. Other lines are untouched. */
export function withOpusParams(sdp: string, bitrate = opusBitrate): string {
  const opus = /^a=rtpmap:(\d+) opus\/48000/im.exec(sdp)?.[1];
  if (!opus) return sdp;
  const wanted = ['stereo=0', 'sprop-stereo=0', 'usedtx=1', `maxaveragebitrate=${bitrate}`];
  return sdp.replace(new RegExp(`^a=fmtp:${opus} (.*)$`, 'im'), (_line, params: string) => {
    const kept = params.split(';').map((item) => item.trim()).filter((item) => item && !wanted.some((name) => item.startsWith(`${name.split('=')[0]}=`)));
    return `a=fmtp:${opus} ${[...kept, ...wanted].join(';')}`;
  });
}

export interface Negotiator {
  /** Adds, swaps or removes the audio track and renegotiates in-band. One negotiation at a time. */
  setTrack(track: MediaStreamTrack | undefined): Promise<void>;
  setBitrate(bitrate: number): Promise<void>;
  answer(sdp: string): void;
  close(): void;
}

/**
 * Host side of the in-band negotiation. The client's first offer had only data channels; the track is added after
 * the handshake, once the role is known, so a role without `audio.listen` never gets an audio m-line.
 */
export function negotiator(pc: RTCPeerConnection, send: (sdp: string) => boolean, timeoutMs = 10_000): Negotiator {
  let wanted: MediaStreamTrack | undefined;
  let transceiver: RTCRtpTransceiver | undefined;
  let waiting: ((sdp: string) => void) | undefined;
  let running = false;
  let dirty = false;
  let closed = false;
  let bitrate = opusBitrate;

  async function apply() {
    const want = wanted;
    if (want) {
      if (!transceiver) {
        transceiver = pc.addTransceiver(want, { direction: 'sendonly' });
      } else {
        await transceiver.sender.replaceTrack(want);
        transceiver.direction = 'sendonly';
      }
    } else if (transceiver) {
      await transceiver.sender.replaceTrack(null);
      transceiver.direction = 'inactive';
    } else return;
    const offer = await pc.createOffer();
    const targetBitrate = bitrate;
    const sdp = withOpusParams(offer.sdp ?? '', targetBitrate);
    await pc.setLocalDescription({ type: 'offer', sdp });
    const answered = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { waiting = undefined; reject(new Error('audio negotiation timed out')); }, timeoutMs);
      waiting = (value) => { clearTimeout(timer); waiting = undefined; resolve(value); };
    });
    answered.catch(() => undefined);
    if (!send(sdp)) throw new Error('audio offer not sent');
    await pc.setRemoteDescription({ type: 'answer', sdp: await answered });
    if (want) {
      const sender = transceiver!.sender;
      const parameters = sender.getParameters();
      if (parameters.encodings?.[0]) {
        parameters.encodings[0].maxBitrate = targetBitrate;
        await sender.setParameters(parameters).catch(() => undefined);
      }
    }
  }

  async function run() {
    if (running) { dirty = true; return; }
    running = true;
    try {
      do { dirty = false; if (!closed && pc.signalingState !== 'closed') await apply().catch(() => undefined); } while (dirty);
    } finally { running = false; }
  }

  return {
    setTrack(track) { wanted = track; return run(); },
    async setBitrate(next) {
      if (next === bitrate) return;
      bitrate = next;
      if (wanted) await run();
    },
    answer(sdp) { waiting?.(sdp); },
    close() { closed = true; wanted = undefined; waiting = undefined; },
  };
}
