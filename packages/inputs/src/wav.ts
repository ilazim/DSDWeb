// SPDX-License-Identifier: GPL-3.0-or-later
import type { AudioFormat } from '@dsdweb/shared';

/** Read a RIFF/WAVE containing uncompressed, signed 16-bit PCM. */
export function readPcm16Wav(bytes: Uint8Array): { format: AudioFormat; samples: Int16Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = 0x52494646;
  const wave = 0x57415645;
  if (view.byteLength < 12 || view.getUint32(0) !== riff || view.getUint32(8) !== wave) {
    throw new Error('Expected a RIFF/WAVE file');
  }

  const end = 8 + view.getUint32(4, true);
  if (end < 12 || end > view.byteLength) throw new Error('Invalid RIFF size');
  let format: AudioFormat | undefined;
  let pcm: DataView | undefined;
  for (let offset = 12; offset < end;) {
    if (offset + 8 > end) throw new Error('Truncated WAV chunk header');
    const id = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > end) throw new Error('Truncated WAV chunk');

    if (id === 0x666d7420) { // fmt chunk
      if (length < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 14, true) !== 16) {
        throw new Error('Expected signed 16-bit PCM');
      }
      const channels = view.getUint16(start + 2, true);
      const sampleRateHz = view.getUint32(start + 4, true);
      if (!channels || !sampleRateHz || view.getUint16(start + 12, true) !== channels * 2) {
        throw new Error('Invalid PCM format');
      }
      format = { sampleRateHz, channels };
    } else if (id === 0x64617461) { // data
      pcm = new DataView(bytes.buffer, bytes.byteOffset + start, length);
    }
  }
  if (!format || !pcm || pcm.byteLength % (format.channels * 2)) throw new Error('Missing or incomplete PCM frames');
  const samples = new Int16Array(pcm.byteLength / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true);
  return { format, samples };
}
