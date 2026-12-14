import { describeError, matches, probe } from './probe.mjs';
import { rawCounter } from './raw-counter.mjs';

onmessage = async ({ data }) => {
  const workerDevices = (await navigator.usb.getDevices()).filter(matches).map(device => ({ serial: device.serialNumber }));
  postMessage({ workerUsb: true, workerDevices, pending: true });
  try {
    const result = data?.rate ? await rawCounter(navigator.usb, data.rate, data.seconds) : await probe(navigator.usb);
    postMessage({ workerUsb: true, workerDevices, result });
  } catch (error) {
    postMessage({ workerUsb: true, workerDevices, error: describeError(error), stack: error.stack });
  }
};
