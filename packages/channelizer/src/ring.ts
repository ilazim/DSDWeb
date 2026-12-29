// SPDX-License-Identifier: GPL-3.0-or-later
export interface RingDescriptor<F extends 'cu8' | 'cf32' = 'cu8' | 'cf32'> {
  format: F;
  memory: SharedArrayBuffer;
  slots: number;
  blockSamples: number;
}

interface BlockInfo {
  /** Complex sample index at this ring's sample rate, relative to the capture epoch. */
  samplePos: number;
  epoch: number;
  gap: boolean;
  rateHz: number;
  centerHz: number;
  generation?: number;
}

type Samples<F> = F extends 'cu8' ? Uint8Array : Float32Array;
const headerBytes = 32;
const infoBytes = 7 * Float64Array.BYTES_PER_ELEMENT;
const readIndex = 0, writeIndex = 1, wakeIndex = 2, closedIndex = 3, droppedIndex = 4, gapsIndex = 5;

export function createRing<F extends RingDescriptor['format']>(format: F, slots: number, blockSamples: number): RingDescriptor<F> {
  if (!Number.isInteger(slots) || slots < 1 || slots > 65_536 || (slots & (slots - 1)) !== 0
    || !Number.isInteger(blockSamples) || blockSamples < 1) throw new RangeError('Invalid SPSC ring size');
  const stride = infoBytes + blockSamples * (format === 'cu8' ? 2 : 8);
  // Round the stride to align the metadata even when the CU8 payload is not 8-byte aligned.
  return { format, slots, blockSamples, memory: new SharedArrayBuffer(headerBytes + slots * Math.ceil(stride / 8) * 8) };
}

export function createRawTap() { return createRing('cu8', 32, 16_384); }

function views<F extends RingDescriptor['format']>({ memory, slots, blockSamples, format }: RingDescriptor<F>) {
  const header = new Int32Array(memory, 0, headerBytes / 4);
  const stride = infoBytes + blockSamples * (format === 'cu8' ? 2 : 8);
  const aligned = Math.ceil(stride / 8) * 8;
  function slot(index: number) {
    const offset = headerBytes + (index & (slots - 1)) * aligned;
    const info = new Float64Array(memory, offset, infoBytes / 8);
    const payload = (format === 'cu8' ? new Uint8Array(memory, offset + infoBytes, 2 * blockSamples)
      : new Float32Array(memory, offset + infoBytes, 2 * blockSamples)) as Samples<F>;
    return { info, payload };
  }
  return { header, slot };
}

function wake(header: Int32Array) {
  Atomics.add(header, wakeIndex, 1);
  Atomics.notify(header, wakeIndex);
}

export function closeRing({ memory }: RingDescriptor) {
  const header = new Int32Array(memory, 0, headerBytes / 4);
  Atomics.store(header, closedIndex, 1);
  wake(header);
}

/** Exactly one producer. Drop a whole incoming block if full; preserve unread data and mark the next write. */
export function ringWriter<F extends RingDescriptor['format']>(ring: RingDescriptor<F>) {
  const { header, slot } = views(ring);
  let pendingGap = false;
  return {
    get closed() { return Atomics.load(header, closedIndex) !== 0; },
    write(data: Samples<F>, { samplePos, epoch, gap, rateHz, centerHz, generation = 0 }: BlockInfo) {
      if (!data.length || data.length % 2 || data.length / 2 > ring.blockSamples) throw new RangeError('Invalid SPSC block size');
      if (Atomics.load(header, closedIndex)) return false;
      const write = Atomics.load(header, writeIndex);
      if (((write - Atomics.load(header, readIndex)) >>> 0) >= ring.slots) {
        pendingGap = true;
        Atomics.add(header, droppedIndex, data.length / 2);
        return false;
      }
      const { info, payload } = slot(write);
      info.set([data.length / 2, samplePos, epoch, gap || pendingGap ? 1 : 0, rateHz, centerHz, generation]);
      payload.set(data);
      if (gap || pendingGap) Atomics.add(header, gapsIndex, 1);
      pendingGap = false;
      Atomics.store(header, writeIndex, write + 1);
      wake(header);
      return true;
    },
    close() { closeRing(ring); },
  };
}

/** Exactly one consumer. Samples are valid only within the synchronous read callback. */
export function ringReader<F extends RingDescriptor['format']>(ring: RingDescriptor<F>) {
  const { header, slot } = views(ring);
  const ready = () => Atomics.load(header, readIndex) !== Atomics.load(header, writeIndex);
  const closed = () => Atomics.load(header, closedIndex) !== 0;
  return {
    get closed() { return closed(); },
    get droppedSamples() { return Atomics.load(header, droppedIndex) >>> 0; },
    get discontinuities() { return Atomics.load(header, gapsIndex) >>> 0; },
    read(consume: (data: Samples<F>, info: BlockInfo & { generation: number }) => void) {
      const read = Atomics.load(header, readIndex);
      if (read === Atomics.load(header, writeIndex)) return false;
      const { info, payload } = slot(read);
      const [count, samplePos, epoch, gap, rateHz, centerHz, generation] = info;
      try {
        consume(payload.subarray(0, 2 * count) as Samples<F>, { samplePos, epoch, gap: !!gap, rateHz, centerHz, generation });
      } finally {
        Atomics.store(header, readIndex, read + 1);
      }
      return true;
    },
    async wait() {
      const token = Atomics.load(header, wakeIndex);
      if (ready() || closed()) return;
      const atomics = Atomics as typeof Atomics & {
        waitAsync?: (array: Int32Array, index: number, value: number) => { value: string | Promise<string> };
      };
      if (atomics.waitAsync) await atomics.waitAsync(header, wakeIndex, token).value;
      else await new Promise(resolve => setTimeout(resolve, 4));
    },
  };
}
