// SPDX-License-Identifier: GPL-3.0-or-later
class CapturePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.audibleFrames = 0;
    this.peak = 0;
    this.port.onmessage = () => this.port.postMessage({ audibleFrames: this.audibleFrames, peak: this.peak });
  }

  process([input]) {
    const [left, right = left] = input;
    if (!left) return true;
    for (let i = 0; i < left.length; i++) {
      const peak = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      if (peak > 0) this.audibleFrames++;
      this.peak = Math.max(peak, this.peak);
    }
    return true; // The silent output keeps the capture node in the render graph.
  }
}

registerProcessor('dsdweb-test-capture', CapturePcm);
