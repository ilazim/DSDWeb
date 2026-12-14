// Offsets identify the first received byte after a break in the ramp.
export function createCounterTracker() {
  const gapLimit = 4096;
  const counterGaps = [];
  let expected;
  let counterMissingModulo = 0;
  let counterDiscontinuities = 0;

  return {
    resetPhase() {
      expected = undefined;
    },
    scan(bytes, byteOffset, transfer, transferCompletedMs) {
      for (let i = 0; i < bytes.length; i++) {
        const actual = bytes[i];
        if (expected !== undefined && actual !== expected) {
          const missingModulo = (actual - expected) & 255;
          counterMissingModulo += missingModulo;
          counterDiscontinuities++;
          if (counterGaps.length < gapLimit) {
            counterGaps.push({ byteOffset: byteOffset + i, transfer, transferCompletedMs, expected, actual, missingModulo });
          }
        }
        expected = (actual + 1) & 255;
      }
    },
    stats() {
      return { counterMissingModulo, counterDiscontinuities, counterGapsOmitted: counterDiscontinuities - counterGaps.length };
    },
    gaps: counterGaps,
  };
}
