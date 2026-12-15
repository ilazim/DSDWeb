// SPDX-License-Identifier: GPL-3.0-or-later
// Standalone AudioWorklet module, loaded by URL. Header indices match pcm-ring.ts.
const READ = 0;
const WRITE = 1;
const ENDED = 2;
const UNDERRUN = 4;
const PLAYED = 5;
const DRAINED = 6;
// Silences longer than this many seconds are idle time between calls, not starvation.
const IDLE_SECONDS = 3;

class DsdPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = null;
    this.phase = 0;
    this.primed = false;
    this.started = false;
    this.cursor = 0;
    this.gap = 0;
    this.port.onmessage = ({ data }) => {
      this.ring = data.ring;
      this.sourceRate = data.sourceRate;
      this.prebuffer = data.prebuffer;
      this.phase = 0;
      this.primed = false;
      this.started = false;
      this.cursor = 0;
      this.gap = 0;
    };
  }

  process(_inputs, [output]) {
    if (!this.ring || !output?.length) return true;
    const { header, frames } = this.ring;
    if (Atomics.load(header, DRAINED)) return true;
    const ended = Atomics.load(header, ENDED);
    const read = Atomics.load(header, READ);
    const write = Atomics.load(header, WRITE);
    const available = (write - read) | 0;
    if (!this.primed && !ended && available < this.prebuffer) {
      if (this.started) this.gap += output[0].length;
      return true;
    }
    this.primed = true;
    // A break that ended within the limit was starvation inside a stream; a longer one was idle time between calls.
    if (this.gap > 0 && this.gap <= IDLE_SECONDS * sampleRate) Atomics.add(header, UNDERRUN, this.gap);
    this.gap = 0;
    let phase = this.cursor === read ? this.phase : 0;
    let offset = 0;
    let rendered = 0;
    const [left, right] = output;
    const mask = frames.length - 1;

    for (; rendered < left.length && offset < available; rendered++) {
      // Need the next sample for interpolation, except at the known end of stream.
      if (phase && offset + 1 === available && !ended) break;
      const a = Atomics.load(frames, (read + offset) & mask);
      const b = offset + 1 < available ? Atomics.load(frames, (read + offset + 1) & mask) : a;
      const fraction = phase / sampleRate;
      const l = (a << 16) >> 16;
      const r = a >> 16;
      left[rendered] = (l + (((b << 16) >> 16) - l) * fraction) / 32768;
      right[rendered] = (r + ((b >> 16) - r) * fraction) / 32768;
      phase += this.sourceRate;
      if (phase >= sampleRate) {
        phase -= sampleRate;
        offset++;
      }
    }

    const next = (read + offset) | 0;
    // If the writer overtook us, the data we just read may have been overwritten.
    if (Atomics.compareExchange(header, READ, read, next) !== read) {
      left.fill(0);
      right.fill(0);
      return true; // This discontinuity is already counted by the producer as an overrun.
    }
    this.phase = phase;
    this.cursor = next;
    Atomics.add(header, PLAYED, rendered);
    this.started ||= rendered > 0;
    if (ended && offset === available) {
      Atomics.store(header, DRAINED, 1);
    } else if (rendered < left.length) {
      this.gap += left.length - rendered;
      this.primed = false;
    }
    return true;
  }
}

registerProcessor('dsdweb-pcm', DsdPcmPlayer);
