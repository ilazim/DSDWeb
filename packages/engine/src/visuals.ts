// SPDX-License-Identifier: GPL-3.0-or-later
export interface VisualFrame {
  spectrum: Float32Array;
  rate: number;
  constellation: Float32Array;
  eye: Float32Array;
  samplesPerSymbol: number;
}

const spectrumSize = 1024;
const constellationSize = 2 * 512;
const eyeSize = 2048;
const header = { version: 0, bins: 1, coordinates: 2, samples: 3, rate: 4, sps: 5 } as const;
const headerBytes = 6 * Int32Array.BYTES_PER_ELEMENT;

function views(buffer: SharedArrayBuffer) {
  return {
    meta: new Int32Array(buffer, 0, headerBytes / Int32Array.BYTES_PER_ELEMENT),
    spectrum: new Float32Array(buffer, headerBytes, spectrumSize),
    constellation: new Float32Array(buffer, headerBytes + spectrumSize * 4, constellationSize),
    eye: new Float32Array(buffer, headerBytes + (spectrumSize + constellationSize) * 4, eyeSize),
  };
}

/** An independent reader of a visual buffer; each tap tracks the snapshots it has seen. */
export function createVisualTap(buffer: SharedArrayBuffer) {
  const { meta, spectrum, constellation, eye } = views(buffer);
  let seen = 0;
  return {
    read(): VisualFrame | undefined {
      const before = Atomics.load(meta, header.version);
      if (before === seen || (before & 1)) return;
      const frame = {
        spectrum: spectrum.slice(0, Atomics.load(meta, header.bins)),
        constellation: constellation.slice(0, Atomics.load(meta, header.coordinates)),
        eye: eye.slice(0, Atomics.load(meta, header.samples)),
        rate: Atomics.load(meta, header.rate),
        samplesPerSymbol: Atomics.load(meta, header.sps),
      };
      if (Atomics.load(meta, header.version) !== before) return;
      seen = before;
      return frame;
    },
  };
}

/** A fresh buffer per replay. Read once per animation frame; undefined means no new snapshot. */
export function createVisualReader() {
  const buffer = new SharedArrayBuffer(headerBytes + (spectrumSize + constellationSize + eyeSize) * 4);
  return { buffer, ...createVisualTap(buffer) };
}

export type VisualReader = ReturnType<typeof createVisualReader>;

export function createVisualWriter(buffer: SharedArrayBuffer) {
  const { meta, spectrum, constellation, eye } = views(buffer);
  return (bins: Float32Array, rate: number, points: Float32Array, samples: Float32Array, sps: number) => {
    // The decoder may be between batches. Do not scroll the waterfall for repeated snapshots.
    if (bins.length === meta[header.bins] && points.length === meta[header.coordinates]
      && samples.length === meta[header.samples] && rate === meta[header.rate] && sps === meta[header.sps]
      && bins.every((value, i) => value === spectrum[i]) && points.every((value, i) => value === constellation[i])
      && samples.every((value, i) => value === eye[i])) return;
    // Single writer: an odd version marks a write in progress; the reader only accepts a stable even version.
    Atomics.add(meta, header.version, 1);
    spectrum.set(bins);
    constellation.set(points);
    eye.set(samples);
    Atomics.store(meta, header.bins, bins.length);
    Atomics.store(meta, header.coordinates, points.length);
    Atomics.store(meta, header.samples, samples.length);
    Atomics.store(meta, header.rate, rate);
    Atomics.store(meta, header.sps, sps);
    Atomics.add(meta, header.version, 1);
  };
}
