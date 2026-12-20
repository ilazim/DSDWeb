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

/** Constellation points (I/Q pairs) in one frame. The decoder snapshot holds up to 512. */
export const constellationPoints = 128;
/** Eye-diagram samples in one frame. The decoder snapshot holds up to 2048; the newest tail is sent. */
export const eyeSamples = 512;

/** Strides I/Q pairs evenly across the snapshot so the newest points are included within the bound. */
export function downsampleConstellation(values: ArrayLike<number>, points = constellationPoints): Float32Array {
  const count = Math.floor(values.length / 2);
  if (count <= points) return Float32Array.from({ length: count * 2 }, (_, at) => values[at]!);
  const out = new Float32Array(points * 2);
  for (let point = 0; point < points; point++) {
    const at = Math.floor((point * count) / points) * 2;
    out[point * 2] = values[at]!;
    out[point * 2 + 1] = values[at + 1]!;
  }
  return out;
}

/** Keeps the newest samples so their symbol phase stays aligned with `samplesPerSymbol`. */
export function trimEye(values: ArrayLike<number>, samples = eyeSamples): Float32Array {
  if (values.length <= samples) return Float32Array.from(values);
  const out = new Float32Array(samples);
  const start = values.length - samples;
  for (let at = 0; at < samples; at++) out[at] = values[start + at]!;
  return out;
}

/**
 * One signed byte per value, scaled by the frame's peak so the strongest sample is 127 in magnitude.
 * Zero values stay zero (the mid byte), so silence still encodes as silence. The plot draws normalize
 * by peak again, so only the shape matters, not the decoder's absolute level.
 */
function encodeScaled(values: ArrayLike<number>, count = values.length): string {
  let peak = 0;
  for (let at = 0; at < count; at++) {
    const value = values[at]!;
    if (Number.isFinite(value)) peak = Math.max(peak, Math.abs(value));
  }
  const bytes = new Uint8Array(count);
  for (let at = 0; at < count; at++) {
    const value = values[at]!;
    const scaled = peak > 0 && Number.isFinite(value) ? Math.round((value / peak) * 127) : 0;
    bytes[at] = Math.max(-127, Math.min(127, scaled)) + 128;
  }
  return toBase64Url(bytes);
}

function decodeScaled(bins: string): Float32Array {
  const bytes = fromBase64Url(bins);
  return Float32Array.from(bytes, (byte) => (byte - 128) / 127);
}

/** Constellation I/Q pairs as one signed byte each, peak-scaled jointly so the axes keep their aspect. */
export function encodeConstellation(values: ArrayLike<number>): string {
  return encodeScaled(values, Math.floor(values.length / 2) * 2);
}

export function decodeConstellation(bins: string): Float32Array {
  const values = decodeScaled(bins);
  return values.length % 2 ? values.slice(0, values.length - 1) : values;
}

/** Eye-diagram samples as one signed byte each, peak-scaled. */
export function encodeEye(values: ArrayLike<number>): string {
  return encodeScaled(values);
}

export function decodeEye(bins: string): Float32Array {
  return decodeScaled(bins);
}
