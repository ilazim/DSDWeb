// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes, type VoiceMode } from './voice-modes';

export const pcmRate = 8000;
const capacity = 65536; // Power of two; just over eight seconds at 8 kHz.

// Kept in sync with audio.worklet.js. Cursors and counters wrap modulo 2^32.
export const pcmHeader = { read: 0, write: 1, ended: 2, overrun: 3, underrun: 4, played: 5, drained: 6 } as const;
export type PcmChannels = 1 | 2;
export const channelsFor = (mode: VoiceMode): PcmChannels => voiceModes[mode].channels;

export interface PcmRing {
  header: Int32Array<SharedArrayBuffer>;
  frames: Int32Array<SharedArrayBuffer>;
  channels: PcmChannels;
}

export function createPcmRing(channels: PcmChannels): PcmRing {
  return {
    header: new Int32Array(new SharedArrayBuffer(Object.keys(pcmHeader).length * Int32Array.BYTES_PER_ELEMENT)),
    frames: new Int32Array(new SharedArrayBuffer(capacity * Int32Array.BYTES_PER_ELEMENT)),
    channels,
  };
}

/** One producer. Both channels fit in one atomic word; reserve space before overwriting old frames. */
export function writePcm(ring: PcmRing, bytes: Uint8Array) {
  const { header, frames, channels } = ring;
  const bytesPerFrame = channels * 2;
  const count = bytes.length / bytesPerFrame; // The worker hands over small, whole-frame blocks.
  const write = Atomics.load(header, pcmHeader.write);
  const oldest = (write + count - frames.length) | 0;
  for (;;) {
    const read = Atomics.load(header, pcmHeader.read);
    const overflow = (oldest - read) | 0;
    if (overflow <= 0) break;
    if (Atomics.compareExchange(header, pcmHeader.read, read, oldest) === read) {
      Atomics.add(header, pcmHeader.overrun, overflow);
      break;
    }
  }
  for (let i = 0; i < count; i++) {
    const offset = i * bytesPerFrame;
    const left = bytes[offset] | (bytes[offset + 1] << 8);
    const right = channels === 2 ? bytes[offset + 2] | (bytes[offset + 3] << 8) : left;
    Atomics.store(frames, (write + i) & (frames.length - 1), left | (right << 16));
  }
  Atomics.store(header, pcmHeader.write, write + count);
}
