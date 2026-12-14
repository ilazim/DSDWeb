// SPDX-License-Identifier: GPL-3.0-or-later
// Header layout matches the wasm stdin PCM transport: read, write, state,
// wake, peak, clip, dropped, polarity.
class MicrophonePcm extends AudioWorkletProcessor {
  constructor({ processorOptions: { memory, pointer } }) {
    super();
    this.header = new Int32Array(memory, pointer, 8);
    this.samples = new Int16Array(memory, pointer + this.header.byteLength, 32768);
    this.peak = 0;
    this.clipping = false;
    this.meterSamples = 0;
  }

  process([[input]]) {
    const { header, samples } = this;
    if (Atomics.load(header, 2) !== 1) return false;
    if (!input) return true;
    const write = Atomics.load(header, 1);
    const available = (write - Atomics.load(header, 0)) >>> 0;
    const count = Math.min(samples.length - available, input.length);
    const polarity = Atomics.load(header, 7) ? -1 : 1;
    for (let i = 0; i < input.length; i++) {
      const value = input[i];
      this.peak = Math.max(this.peak, Math.abs(value));
      this.clipping ||= Math.abs(value) >= 1;
      if (i < count) {
        samples[(write + i) & (samples.length - 1)] = Math.max(-32768, Math.min(32767, Math.round(value * polarity * 32768)));
      }
    }
    this.meterSamples += input.length;
    if (this.meterSamples >= 2400) {
      Atomics.store(header, 4, Math.round(Math.min(1, this.peak) * 32768));
      Atomics.store(header, 5, Number(this.clipping));
      this.peak = 0;
      this.clipping = false;
      this.meterSamples = 0;
    }
    if (count < input.length) Atomics.add(header, 6, input.length - count);
    if (count) {
      Atomics.store(header, 1, write + count);
      Atomics.add(header, 3, 1);
      Atomics.notify(header, 3);
    }
    return true;
  }
}

registerProcessor('dsdweb-microphone', MicrophonePcm);
