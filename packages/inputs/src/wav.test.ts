// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { readPcm16Wav } from './wav';

describe('readPcm16Wav', () => {
  // 48 kHz mono format, odd-length JUNK chunk with padding, then three signed samples.
  const wav = Buffer.from(
    '524946463400000057415645' +
    '666d7420100000000100010080bb00000077010002001000' +
    '4a554e4b010000004200' +
    '646174610600000000800000ff7f',
    'hex',
  );

  it('reads signed little-endian PCM after a padded chunk', () => {
    const { format, samples } = readPcm16Wav(wav);
    expect(format).toEqual({ sampleRateHz: 48_000, channels: 1 });
    expect([...samples]).toEqual([-32768, 0, 32767]);
  });

  it('rejects a truncated file', () => {
    expect(() => readPcm16Wav(wav.subarray(0, -1))).toThrow('Invalid RIFF size');
  });

  it('rejects a partial interleaved frame', () => {
    const stereo = Buffer.from(wav);
    stereo.writeUInt16LE(2, 22);
    stereo.writeUInt16LE(4, 32);
    expect(() => readPcm16Wav(stereo)).toThrow('incomplete PCM frames');
  });
});
