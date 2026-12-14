// SPDX-License-Identifier: GPL-3.0-or-later
import { describeUsbError, rtlFilter, usbApi } from './rtl-device';
import { runRadio, type RtlMessage, type RtlSetting, type RtlWorkerStart } from './rtl-runtime';
import { rtlTransport } from './rtl-transport';

const worker = self as unknown as {
  postMessage(message: RtlMessage): void;
  onmessage: (event: MessageEvent<RtlWorkerStart | RtlSetting>) => void;
};
const settings: RtlSetting[] = [];

worker.onmessage = ({ data }) => {
  if ('id' in data) { settings.push(data); return; }
  const start = data;
  async function run() {
    try {
      const devices = (await usbApi().getDevices()).filter(device => device.vendorId === rtlFilter.vendorId
        && device.productId === rtlFilter.productId && device.serialNumber === start.serialNumber);
      if (devices.length !== 1) throw new Error('The selected RTL-SDR could not be uniquely reopened by the worker');
      await runRadio(start, devices[0], message => worker.postMessage(message), undefined, settings);
    } catch (error) {
      rtlTransport(start).close();
      worker.postMessage({ type: 'error', message: describeUsbError(error) });
    } finally {
      worker.postMessage({ type: 'closed' });
    }
  }
  void run();
};
