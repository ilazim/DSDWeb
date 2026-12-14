import { closeRadio, configureRadio, openRadio } from './probe.mjs';
import { createBulkReader } from './bulk-reads.mjs';
import { createCounterTracker } from './counter-tracker.mjs';

export async function rawCounter(usb, requestedRate, duration) {
  const { rtl, serial } = await openRadio(usb);
  const bulk = createBulkReader(rtl);
  let result;
  try {
    const applied = await configureRadio(rtl, requestedRate);
    await rtl.com.setDemodReg(0, 0x19, 0x07, 1);
    await rtl.resetBuffer();
    let bytesReceived = 0;
    let transfers = 0;
    const tracker = createCounterTracker();
    const start = performance.now();
    let now;
    do {
      const { bytes, completedAt } = await bulk.read();
      now = completedAt;
      tracker.scan(bytes, bytesReceived, ++transfers, completedAt - start);
      bytesReceived += bytes.length;
    } while (now - start < duration * 1000);
    const seconds = (now - start) / 1000;
    result = { tuner: rtl.tuner.constructor.name, serial, requestedRate, ...applied, seconds, bytesReceived,
      expectedNominalBytes: Math.round(2 * applied.rate * seconds), ...tracker.stats(), counterGaps: tracker.gaps };
  } finally {
    await bulk.drain();
    const closeWarning = await closeRadio(rtl);
    if (result && closeWarning) result.closeWarning = closeWarning;
  }
  return result;
}
