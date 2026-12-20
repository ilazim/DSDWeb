// SPDX-License-Identifier: GPL-3.0-or-later
// Standalone AudioWorklet module, loaded by URL. Header indices match pcm-ring.ts.
const READ = 0;
const WRITE = 1;
const ENDED = 2;
const UNDERRUN = 4;
const PLAYED = 5;
const DRAINED = 6;
const VOICE = 7;
const LAST_WRITE_MS = 8;
const VOICE_START_WRITE = 10;
const VOICE_CHANGED_MS = 11;
const ESTIMATED_UNDERRUN = 12;
const INITIAL_IDLE = 2;
// Keep the old estimate for sources that have no voice-boundary signal.
const IDLE_SECONDS = 3;
const wallTime = (header, index, now) => now + ((Atomics.load(header, index) - now) | 0);

class DsdPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = null;
    this.phase = 0;
    this.primed = false;
    this.started = false;
    this.cursor = 0;
    this.gap = null;
    this.voice = 0;
    this.playedVoice = false;
    this.port.onmessage = ({ data }) => {
      this.ring = data.ring;
      this.run = data.run;
      this.sourceRate = data.sourceRate;
      this.prebuffer = data.prebuffer;
      this.phase = 0;
      this.primed = false;
      this.started = false;
      this.cursor = 0;
      this.gap = null;
      this.voice = 0;
      this.playedVoice = false;
    };
  }

  recordGap(header, frames, kind, bufferedFrames) {
    if (this.gap?.kind !== kind) this.finishGap(header);
    if (!this.gap) {
      this.gap = { kind, frames: 0 };
      if (kind !== 'untracked') {
        const now = Date.now();
        Object.assign(this.gap, { startedAtMs: now, bufferedFrames, sampleRate,
          lastPcmAtMs: this.started || bufferedFrames ? wallTime(header, LAST_WRITE_MS, now) : null,
          voiceChangedAtMs: this.voice === INITIAL_IDLE ? null : wallTime(header, VOICE_CHANGED_MS, now) });
      }
    }
    this.gap.frames += frames;
    if (kind === 'voice-underrun') Atomics.add(header, UNDERRUN, frames);
  }

  finishGap(header) {
    if (!this.gap) return;
    const gap = this.gap;
    this.gap = null;
    if (gap.kind === 'untracked') {
      if (gap.frames <= IDLE_SECONDS * sampleRate) {
        Atomics.add(header, UNDERRUN, gap.frames);
        Atomics.add(header, ESTIMATED_UNDERRUN, gap.frames);
      }
      return;
    }
    this.port.postMessage({ run: this.run, gap: { ...gap, endedAtMs: Date.now() } });
  }

  process(_inputs, [output]) {
    if (!this.ring || !output?.length) return true;
    const { header, frames } = this.ring;
    if (Atomics.load(header, DRAINED)) return true;
    const ended = Atomics.load(header, ENDED);
    const voice = Atomics.load(header, VOICE);
    if (voice !== this.voice) {
      this.finishGap(header);
      this.voice = voice;
      this.playedVoice = false;
    }
    const active = (voice & 1) !== 0;
    const read = Atomics.load(header, READ);
    const write = Atomics.load(header, WRITE);
    const available = (write - read) | 0;
    // A voice call can end before accumulating the full prebuffer. Play its queued tail
    // at once rather than leaving it there until another call happens to arrive.
    const shortTail = voice !== 0 && voice !== INITIAL_IDLE && !active && available > 0;
    const kind = voice === 0 ? 'untracked' : !active ? 'idle' : this.playedVoice ? 'voice-underrun' : 'voice-startup';
    if (!this.primed && !ended && !shortTail && available < this.prebuffer) {
      if (this.started || active) this.recordGap(header, output[0].length, kind, available);
      return true;
    }
    this.primed = true;
    this.finishGap(header);
    let phase = this.cursor === read ? this.phase : 0;
    let offset = 0;
    let rendered = 0;
    const [left, right] = output;
    const mask = frames.length - 1;

    for (; rendered < left.length && offset < available; rendered++) {
      // Need the next sample for interpolation, except at the known end of stream.
      if (phase && offset + 1 === available && !ended && !shortTail) break;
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
    if (active && rendered > 0 && ((next - Atomics.load(header, VOICE_START_WRITE)) | 0) > 0) this.playedVoice = true;
    if (ended && offset === available) {
      Atomics.store(header, DRAINED, 1);
    } else if (rendered < left.length) {
      if (this.started || active) {
        this.recordGap(header, left.length - rendered, active && this.playedVoice ? 'voice-underrun' : kind, available - offset);
      }
      this.primed = false;
    }
    return true;
  }
}

registerProcessor('dsdweb-pcm', DsdPcmPlayer);
