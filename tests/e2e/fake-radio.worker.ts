// SPDX-License-Identifier: GPL-3.0-or-later
import { runRadio, type RtlSetting, type RtlWorkerStart } from '../../packages/inputs/src/rtl-runtime';
import type { OpenRadio } from '../../packages/inputs/src/rtl-device';

const settings: RtlSetting[] = [];
let disconnected = false;
const samplesPerTransfer = 8_192;
self.onmessage = async ({ data }: MessageEvent<RtlWorkerStart & { failOpen?: boolean } | RtlSetting | { fault: true }>) => {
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
  // A spec can ask for the capture to play over and over (response header `x-fixture-loop: 1`), so its calls stay on air.
  let loop = false;
  let fixtureCenter = 0;
  let fixtureRate = 0;
  const spanIq = data.rawTap && await fetch('/fixture-span.cu8').then(response => {
    if (!response.ok) throw new Error(`Fake RTL span: HTTP ${response.status}`);
    loop = response.headers.get('x-fixture-loop') === '1';
    fixtureCenter = Number(response.headers.get('x-fixture-center'));
    fixtureRate = Number(response.headers.get('x-fixture-rate'));
    return response.arrayBuffer();
  }).catch(error => { self.postMessage({ type: 'error', message: String(error) }); });
  if (data.rawTap && !spanIq) { self.postMessage({ type: 'closed' }); return; }
  const block = new Uint8Array(spanIq ? 2 * samplesPerTransfer : 32_768).fill(128);
  let sampleOffset = 0;
  let nextTransfer = 0;
  const device = {
    get opened() { return opened; },
    async close() { if (pending) throw new Error('USB close with pending bulk reads'); opened = false; },
    async transferIn() {
      if (!opened) throw new Error('USB bulk read on closed device');
      pending++;
      const offset = sampleOffset;
      const duration = spanIq ? samplesPerTransfer / data.sampleRate * 1000 : 90;
      if (spanIq) {
        sampleOffset += block.length;
        nextTransfer = Math.max(nextTransfer, performance.now() - duration) + duration;
      }
      await new Promise(resolve => setTimeout(resolve, spanIq ? nextTransfer - performance.now() : duration));
      pending--;
      if (disconnected) throw new DOMException('USB bulk transfer failed', 'NetworkError');
      const at = spanIq && loop ? offset % (Math.floor(spanIq.byteLength / block.length) * block.length) : offset;
      const usable = spanIq ? Math.min(block.length, spanIq.byteLength - at) : 0;
      const dataView = spanIq && usable === block.length ? new DataView(spanIq, at, usable) : new DataView(block.buffer);
      return { status: 'ok', data: dataView };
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
        if (fixtureCenter && hz !== fixtureCenter) throw new Error(`Fixture requires physical center ${fixtureCenter}, got ${hz}`);
        if (hz === 390_738_000) retuning = true;
        if (retuning && hz === 390_788_000) { // 390.500 MHz channel plus the decoder's Fs/4 offset.
          if (opens === 1) throw Object.assign(new Error('control write failed: error -9'), { code: -9 });
          if (ppm !== 45 || gain !== 27 || rate !== 1_152_000 || !bias) {
            throw new Error(`Reopen did not restore settings: ${JSON.stringify({ ppm, gain, rate, bias })}`);
          }
        }
        return hz;
      },
      async setSampleRate(value: number) {
        if (fixtureRate && value !== fixtureRate) throw new Error(`Fixture requires sample rate ${fixtureRate}, got ${value}`);
        return rate = value;
      },
      async setFrequencyCorrection(value: number) { ppm = value; },
      async setGain(value: number | null) { gain = value; },
      async enableBiasTee(value: boolean) { bias = value; },
      async setDirectSamplingMethod() {},
      async resetBuffer() {},
      close: device.close,
    } };
  };
  try {
    await runRadio(data, device, message => self.postMessage(message), open, settings);
  } catch (error) { self.postMessage({ type: 'error', message: String(error) }); }
  finally { self.postMessage({ type: 'closed' }); }
};
