import { closeRadio, describeError, openRadio } from './probe.mjs';
import { createBulkReader } from './bulk-reads.mjs';
import { createCounterTracker } from './counter-tracker.mjs';
import { tuneWithRetry } from './tune-retry.mjs';

const [iqRead, iqWrite, cmdRead, cmdWrite, state, wake, counterSlot, engineMissing, engineDiscontinuities, rateSlot] =
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const iqSize = 1 << 20;
const cmdSize = 1024;
const samplesPerRead = 16_384;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let stopping = false;
onmessage = ({ data }) => {
  if (data.stop) stopping = true;
  else run(data).catch(error => postMessage({ error: describeError(error), stack: error.stack }));
};

async function run({ memory, pointer, synthetic = false, counter = false, requestedRate = 0, strategy = 'reopen' }) {
  const slots = new Int32Array(memory, pointer, 10);
  const iq = new Uint8Array(memory, pointer + slots.byteLength, iqSize);
  const commands = new Uint8Array(memory, iq.byteOffset + iqSize, cmdSize);
  const load = index => Atomics.load(slots, index) >>> 0;
  const notify = () => {
    Atomics.add(slots, wake, 1);
    Atomics.notify(slots, wake);
  };
  function write(bytes) {
    const write = load(iqWrite);
    const free = iqSize - ((write - load(iqRead)) >>> 0);
    if (bytes.length > free) return false;
    const offset = write % iqSize;
    const first = Math.min(bytes.length, iqSize - offset);
    iq.set(bytes.subarray(0, first), offset);
    iq.set(bytes.subarray(first), 0);
    Atomics.store(slots, iqWrite, write + bytes.length);
    notify();
    return true;
  }

  let rtl;
  let bulk;
  let tuner = 'R820T';
  let rate = 0;
  let actualHz = 0;
  let manual = false;
  let gain = 0;
  let digitalAgc = false;
  let ppm = 0;
  let test = counter;
  let tune;
  let bytesReceived = 0;
  let bytesEnqueued = 0;
  let overflowBytes = 0;
  let bulkTransfers = 0;
  let shortTransfers = 0;
  let transferErrors = 0;
  const tracker = createCounterTracker();
  let started;
  let last;
  const word = new DataView(new ArrayBuffer(5));

  async function recover() {
    const oldDevice = rtl.com.device;
    if (strategy === 'reset') {
      try {
        await oldDevice.reset();
      } finally {
        if (oldDevice.opened) await oldDevice.close();
      }
    } else if (oldDevice.opened) {
      // The control pipe is already failing. Close the handle without tuner register writes.
      await oldDevice.close();
    }
    ({ rtl } = await openRadio(navigator.usb));
    bulk = createBulkReader(rtl);
    await rtl.setSampleRate(rate);
    await rtl.setFrequencyCorrection(ppm);
    await rtl.setGain(manual ? gain : null);
    await rtl.com.setDemodReg(0, 0x19, test ? 0x07 : digitalAgc ? 0x25 : 0x05, 1);
  }

  function stats() {
    return { rate, actualHz, manual, gain: rtl?.getGain() ?? gain, ppm, bytesReceived, bytesEnqueued, overflowBytes,
      bulkTransfers, shortTransfers, transferErrors,
      bytesDequeued: bytesEnqueued - ((load(iqWrite) - load(iqRead)) >>> 0),
      ...tracker.stats(), engineMissingModulo: load(engineMissing),
      engineDiscontinuities: load(engineDiscontinuities), seconds: started === undefined ? 0 : (last - started) / 1000,
      expectedNominalBytes: started === undefined ? 0 : Math.round(2 * rate * (last - started) / 1000) };
  }

  try {
    if (!synthetic) {
      ({ rtl } = await openRadio(navigator.usb));
      bulk = createBulkReader(rtl);
      tuner = rtl.tuner.constructor.name;
    }
    const header = new Uint8Array([82, 84, 76, 48, 0, 0, 0, tuner === 'R828D' ? 6 : 5, 0, 0, 0, 29]);
    write(header);
    Atomics.store(slots, counterSlot, counter ? 1 : 0);
    Atomics.store(slots, rateSlot, requestedRate);
    Atomics.store(slots, state, 1);
    postMessage({ ready: true, tuner, synthetic });

    while (!stopping && load(state) === 1) {
      let reset = false;
      let register = false;
      while (((load(cmdWrite) - load(cmdRead)) >>> 0) >= 5) {
        // A pthread can publish a command at any time. Drain after observing it,
        // before touching registers. Subsequent commands see an empty queue of reads.
        await bulk?.drain();
        if (stopping || load(state) !== 1) break;
        const read = load(cmdRead);
        for (let i = 0; i < 5; i++) word.setUint8(i, commands[(read + i) % cmdSize]);
        Atomics.store(slots, cmdRead, read + 5);
        notify();
        const command = word.getUint8(0);
        const value = word.getUint32(1);
        const signed = word.getInt32(1);
        switch (command) {
          case 0x01: {
            const errors = [];
            tune = { requestedHz: value, receivedAt: performance.timeOrigin + performance.now(), errors };
            const recoveries = [];
            tune.recoveries = recoveries;
            let attempt = 0;
            const result = await tuneWithRetry(async () => {
              if (!rtl) return value;
              if (++attempt > 1 && ['reset', 'reopen'].includes(strategy) && rate) {
                const start = performance.now();
                try {
                  await recover();
                  recoveries.push({ attempt, ms: performance.now() - start });
                } catch (error) {
                  postMessage({ recoveryFailure: { attempt, error: describeError(error) } });
                  throw error;
                }
              }
              return rtl.setCenterFrequency(value);
            }, failure => {
              errors.push(failure);
              postMessage({ tuneFailure: { requestedHz: value, ...failure } });
            }, strategy === 'backoff' ? () => sleep(errors.length === 1 ? 500 : 1000) : sleep);
            ({ actualHz } = result);
            tune.attempts = result.attempts;
            reset = true;
            break;
          }
          case 0x02:
            if (value === rate) break;
            rate = rtl ? await rtl.setSampleRate(value) : value;
            reset = true;
            register = true;
            break;
          case 0x03:
            manual = value !== 0;
            await rtl?.setGain(manual ? gain : null);
            register = true;
            break;
          case 0x04:
            gain = signed / 10;
            if (manual) await rtl?.setGain(gain);
            register = true;
            break;
          case 0x05:
            if (signed === ppm) break;
            ppm = signed;
            await rtl?.setFrequencyCorrection(signed);
            reset = true;
            register = true;
            break;
          case 0x07:
            test = counter || value !== 0;
            register = true;
            reset = true;
            break;
          case 0x08:
            digitalAgc = value !== 0;
            register = true;
            break;
          case 0x09:
            await rtl?.setDirectSamplingMethod(value);
            reset = true;
            register = true;
            break;
          case 0x0a:
            // R820T/R828D use a low IF; only the disabled offset-tuning setting is supported.
            if (value !== 0) postMessage({ unsupportedCommand: command, value });
            break;
          case 0x0e:
            await rtl?.enableBiasTee(value !== 0);
            break;
          default:
            postMessage({ unsupportedCommand: command, value });
        }
        postMessage({ command, value: command === 4 || command === 5 ? signed : value, actualHz, rate, gain, manual });
      }
      if (stopping || load(state) !== 1) break;
      if (!rate || !actualHz) {
        await sleep(4);
        continue;
      }
      if (register) await rtl?.com.setDemodReg(0, 0x19, test ? 0x07 : digitalAgc ? 0x25 : 0x05, 1);
      if (reset) {
        await rtl?.resetBuffer();
        tracker.resetPhase();
      }
      started ??= performance.now();
      let bytes;
      let completedAt;
      if (rtl) {
        try {
          ({ bytes, completedAt } = await bulk.read());
        } catch (error) {
          transferErrors++;
          throw error;
        }
        bulkTransfers++;
        if (bytes.length !== samplesPerRead * 2) shortTransfers++;
      } else {
        await sleep(samplesPerRead / rate * 1000);
        bytes = new Uint8Array(samplesPerRead * 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = (bytesReceived + i) & 255;
        completedAt = performance.now();
        bulkTransfers++;
      }
      if (bytes.length % 2 !== 0) throw new Error(`Odd WebUSB transfer length: ${bytes.length}`);
      const now = performance.now();
      if (test) tracker.scan(bytes, bytesReceived, bulkTransfers, completedAt - started);
      bytesReceived += bytes.length;
      if (write(bytes)) {
        bytesEnqueued += bytes.length;
        if (tune) {
          const enqueuedAt = performance.timeOrigin + now;
          postMessage({ tune: { ...tune, actualHz, enqueuedAt, firstEnqueueMs: enqueuedAt - tune.receivedAt } });
          tune = undefined;
        }
      } else {
        overflowBytes += bytes.length;
      }
      if (last === undefined || now - last >= 1000) {
        last = now;
        postMessage({ stats: stats() });
      }
    }
  } finally {
    last = performance.now();
    postMessage({ final: { ...stats(), counterGaps: tracker.gaps } });
    Atomics.store(slots, state, 2);
    notify();
    await bulk?.drain();
    const closeWarning = rtl ? await closeRadio(rtl) : null;
    postMessage({ closed: true, closeWarning });
  }
}
