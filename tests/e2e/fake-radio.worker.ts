// SPDX-License-Identifier: GPL-3.0-or-later
import { runRadio, type RtlSetting, type RtlWorkerStart } from '../../packages/inputs/src/rtl-runtime';
import type { OpenRadio } from '../../packages/inputs/src/rtl-device';

const settings: RtlSetting[] = [];
let disconnected = false;
self.onmessage = ({ data }: MessageEvent<RtlWorkerStart & { failOpen?: boolean } | RtlSetting | { fault: true }>) => {
  if ('fault' in data) { disconnected = true; return; }
  if ('id' in data) { settings.push(data); return; }
  let pending = 0;
  let opens = 0;
  let opened = false;
  let ppm = 0;
  let gain: number | null = null;
  let bias = false;
  let rate = 0;
  let retuning = false;
  const block = new Uint8Array(32768).fill(128);
  const device = {
    get opened() { return opened; },
    async close() { if (pending) throw new Error('USB close with pending bulk reads'); opened = false; },
    async transferIn() {
      if (!opened) throw new Error('USB bulk read on closed device');
      pending++;
      await new Promise(resolve => setTimeout(resolve, 90));
      pending--;
      if (disconnected) throw new DOMException('USB bulk transfer failed', 'NetworkError');
      return { status: 'ok', data: new DataView(block.buffer) };
    },
  } as unknown as USBDevice;
  const open = async (): Promise<OpenRadio> => {
    if (data.failOpen) throw new Error('Authorized RTL-SDR is unavailable');
    opens++;
    opened = true;
    ppm = 0;
    gain = null;
    rate = 0;
    bias = false;
    return { tuner: 'R820T', setDigitalAgc: async () => {}, radio: {
      async setCenterFrequency(hz: number) {
        if (pending) throw new Error('Retune before draining bulk reads');
        if (hz === 390_738_000) retuning = true;
        if (retuning && hz === 390_788_000) { // 390.500 MHz channel plus the decoder's Fs/4 offset.
          if (opens === 1) throw Object.assign(new Error('control write failed: error -9'), { code: -9 });
          if (ppm !== 45 || gain !== 27 || rate !== 1_152_000 || !bias) {
            throw new Error(`Reopen did not restore settings: ${JSON.stringify({ ppm, gain, rate, bias })}`);
          }
        }
        return hz;
      },
      async setSampleRate(value: number) { return rate = value; },
      async setFrequencyCorrection(value: number) { ppm = value; },
      async setGain(value: number | null) { gain = value; },
      async enableBiasTee(value: boolean) { bias = value; },
      async setDirectSamplingMethod() {},
      async resetBuffer() {},
      close: device.close,
    } };
  };
  void runRadio(data, device, message => self.postMessage(message), open, settings)
    .catch(error => self.postMessage({ type: 'error', message: String(error) }))
    .finally(() => self.postMessage({ type: 'closed' }));
};
