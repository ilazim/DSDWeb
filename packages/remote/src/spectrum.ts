// SPDX-License-Identifier: GPL-3.0-or-later
import { fromBase64Url, toBase64Url } from './encoding';

export const spectrumBins = 256;
export const spectrumFloorDb = -100;
export const spectrumTopDb = 30;

/** Reduces a spectrum to at most `bins` values, keeping the strongest value of each group so narrow signals stay visible. */
export function downsampleSpectrum(values: ArrayLike<number>, bins = spectrumBins): Float32Array {
  if (values.length <= bins) return Float32Array.from(values);
  const out = new Float32Array(bins);
  for (let bin = 0; bin < bins; bin++) {
    const from = Math.floor((bin * values.length) / bins);
    const to = Math.max(from + 1, Math.floor(((bin + 1) * values.length) / bins));
    let peak = -Infinity;
    for (let at = from; at < to; at++) peak = Math.max(peak, values[at]!);
    out[bin] = peak;
  }
  return out;
}

/** One byte per bin, 0 at the floor and 255 at the top of the plot range; the text goes in a `spectrum` message. */
export function encodeSpectrum(values: ArrayLike<number>): string {
  const bytes = new Uint8Array(values.length);
  for (let at = 0; at < values.length; at++) {
    const scaled = ((values[at]! - spectrumFloorDb) / (spectrumTopDb - spectrumFloorDb)) * 255;
    bytes[at] = Number.isFinite(scaled) ? Math.max(0, Math.min(255, Math.round(scaled))) : 0;
  }
  return toBase64Url(bytes);
}

export function decodeSpectrum(bins: string): Float32Array {
  const bytes = fromBase64Url(bins);
  return Float32Array.from(bytes, (byte) => spectrumFloorDb + (byte / 255) * (spectrumTopDb - spectrumFloorDb));
}
