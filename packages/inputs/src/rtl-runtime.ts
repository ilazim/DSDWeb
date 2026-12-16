// SPDX-License-Identifier: GPL-3.0-or-later
import type { InputRing } from '@dsdweb/shared';
import { ringWriter, type RingDescriptor } from '@dsdweb/channelizer/ring';
import { createBulkReader, describeUsbError, openRadio, retryableControlError, sleep } from './rtl-device';
import { rtlTransport } from './rtl-transport';

export interface RtlStatus {
  requestedFrequencyHz: number;
  frequencyHz: number;
  sampleRate: number;
  bytesRead: number;
  droppedBytes: number;
  recoveries: number;
  ppm: number;
}

export type RtlMessage = { type: 'ready' } | { type: 'closed' }
  | { type: 'applied'; id: number; error?: string }
  | { type: 'status'; status: RtlStatus } | { type: 'error'; message: string };

export interface RtlSetting { id: number; key: 'gainDb' | 'ppm' | 'biasTee' | 'autoPpm'; value: number | null | boolean }

export interface RtlWorkerStart extends InputRing {
  serialNumber: string | null;
  sampleRate: number;
  autoPpm?: boolean;
  ppm?: number;
  rawTap?: RingDescriptor<'cu8'>;
}

export async function runRadio(
  start: RtlWorkerStart, device: USBDevice, post: (message: RtlMessage) => void, open = openRadio,
  settings: RtlSetting[] = [],
) {
  const transport = rtlTransport(start);
  const bulk = createBulkReader(device);
  const tap = start.rawTap && ringWriter(start.rawTap);
  let epoch = 1;
  let samplePos = 0;
  let gap = true;
  let handle: Awaited<ReturnType<typeof openRadio>> | undefined;
  const status: RtlStatus = { requestedFrequencyHz: 0, frequencyHz: 0, sampleRate: 0, bytesRead: 0, droppedBytes: 0, recoveries: 0, ppm: start.ppm ?? 0 };
  let auto = start.autoPpm === true;
  let requestedRate = 0;
  let gain = 0;
  let manual = false;
  let ppm = start.ppm ?? 0;
  let bias = false;
  let agc = false;
  let direct = 0;
  let nextStatus = 0;
  // The decoder may resend its startup radio options on retune. Preserve explicit
  // worker-side controls until the session ends.
  // While auto-PPM is on, the decoder's 0x05 commands are its measurements and always apply.
  const overrides = new Set<RtlSetting['key']>();

  function resetCapture() {
    epoch++;
    samplePos = 0;
    gap = true;
  }

  async function drain() {
    const discarded = await bulk.drain();
    if (!tap || !discarded.length) return;
    for (const transfer of discarded) {
      if (transfer instanceof Error || transfer.status !== 'ok' || !transfer.data || transfer.data.byteLength % 2) {
        resetCapture();
        return;
      }
      samplePos += transfer.data.byteLength / 2;
    }
    gap = true;
  }

  async function resetBuffer(radio: NonNullable<typeof handle>['radio']) {
    if (tap) resetCapture();
    await radio.resetBuffer();
  }

  async function applyPpm(radio: NonNullable<typeof handle>['radio'], value: number) {
    await radio.setFrequencyCorrection(value);
    if (tap) {
      // WebRTLSDR reprograms both values internally on PPM changes but discards their returns.
      // Refresh the applied values before publishing a new capture epoch.
      if (requestedRate) status.sampleRate = await radio.setSampleRate(requestedRate);
      if (status.requestedFrequencyHz) status.frequencyHz = await radio.setCenterFrequency(status.requestedFrequencyHz);
    }
    await resetBuffer(radio);
    ppm = status.ppm = value;
  }

  async function reopen() {
    if (tap) resetCapture();
    if (device.opened) await device.close(); // The failed control pipe is not safe for tuner power-down writes.
    handle = await open(device);
    if (tap) await handle.radio.setFrequencyCorrection(ppm);
    if (requestedRate) status.sampleRate = await handle.radio.setSampleRate(requestedRate);
    if (!tap) await handle.radio.setFrequencyCorrection(ppm);
    await handle.radio.setGain(manual ? gain : null);
    await handle.radio.setDirectSamplingMethod(direct);
    await handle.setDigitalAgc(agc);
    if (bias) await handle.radio.enableBiasTee(true);
    status.recoveries++;
  }

  async function withRecovery(apply: (radio: NonNullable<typeof handle>) => Promise<void>, retune = false) {
    for (let attempt = 0; transport.running; attempt++) {
      try {
        if (attempt) {
          await reopen();
          if (!retune && status.requestedFrequencyHz) {
            status.frequencyHz = await handle!.radio.setCenterFrequency(status.requestedFrequencyHz);
            await handle!.radio.resetBuffer();
          }
        }
        await apply(handle!);
        return;
      } catch (error) {
        if (!retryableControlError(error) || attempt >= 3) throw error;
        await sleep(150);
      }
    }
  }

  try {
    handle = await open(device);
    transport.write(new Uint8Array([82, 84, 76, 48, 0, 0, 0, handle.tuner === 'R828D' ? 6 : 5, 0, 0, 0, 29]));
    if (!transport.ready(start.sampleRate)) return;
    post({ type: 'ready' });
    while (transport.running) {
      let command;
      while (transport.running && (command = transport.command())) {
        // Drain all submitted transfers before writes to tuner/demodulator registers.
        await drain();
        if (!transport.running) break;
        const { code, value } = command;
        await withRecovery(async ({ radio, setDigitalAgc }) => {
          switch (code) {
            case 1:
              status.frequencyHz = await radio.setCenterFrequency(value);
              await resetBuffer(radio);
              status.requestedFrequencyHz = value;
              break;
            case 2:
              if (value !== requestedRate) {
                status.sampleRate = await radio.setSampleRate(value);
                await resetBuffer(radio);
                requestedRate = value;
              }
              break;
            case 3:
              if (overrides.has('gainDb')) break;
              await radio.setGain(value !== 0 ? gain : null);
              manual = value !== 0;
              break;
            case 4:
              if (overrides.has('gainDb')) break;
              if (manual) await radio.setGain(value / 10);
              gain = value / 10;
              break;
            case 5:
              if (!auto && overrides.has('ppm')) break;
              await applyPpm(radio, value);
              break;
            case 8:
              await setDigitalAgc(value !== 0);
              agc = value !== 0;
              break;
            case 9:
              await radio.setDirectSamplingMethod(value);
              if (tap && status.requestedFrequencyHz && value !== direct) {
                status.frequencyHz = await radio.setCenterFrequency(status.requestedFrequencyHz);
              }
              await resetBuffer(radio);
              direct = value;
              break;
            case 14:
              if (overrides.has('biasTee')) break;
              if (bias !== (value !== 0)) await radio.enableBiasTee(value !== 0);
              bias = value !== 0;
              break;
          }
        }, code === 1);
        if (code === 1 || code === 2 || code === 5) post({ type: 'status', status: { ...status } });
      }
      for (const setting of settings.splice(0)) {
        await drain();
        if (!transport.running) break;
        if (setting.key === 'autoPpm') {
          auto = Boolean(setting.value);
          if (auto) overrides.delete('ppm');
          post({ type: 'applied', id: setting.id });
          continue;
        }
        try {
          await withRecovery(async ({ radio }) => {
            if (setting.key === 'gainDb') {
              const value = setting.value as number | null;
              await radio.setGain(value);
              manual = value !== null;
              gain = value ?? 0;
            } else if (setting.key === 'ppm') {
              await applyPpm(radio, Number(setting.value));
              auto = false;
            } else {
              await radio.enableBiasTee(Boolean(setting.value));
              bias = Boolean(setting.value);
            }
          });
          overrides.add(setting.key);
          post({ type: 'applied', id: setting.id });
        } catch (error) {
          post({ type: 'applied', id: setting.id, error: describeUsbError(error) });
        }
      }
      if (!transport.running) break;
      if (!requestedRate || !status.frequencyHz) { await sleep(4); continue; }
      const bytes = await bulk.read();
      status.bytesRead += bytes.length;
      if (!transport.write(bytes)) status.droppedBytes += bytes.length;
      // Bulk endpoint bytes are unchanged, before the native widening/Fs/4 path.
      if (tap && bytes.length) {
        const step = start.rawTap!.blockSamples * 2;
        for (let i = 0; i < bytes.length; i += step) {
          const data = bytes.subarray(i, i + step);
          tap.write(data, { samplePos, epoch, gap, rateHz: status.sampleRate, centerHz: status.frequencyHz });
          samplePos += data.length / 2;
          gap = false;
        }
      }
      if (performance.now() >= nextStatus) {
        post({ type: 'status', status: { ...status } });
        nextStatus = performance.now() + 250;
      }
    }
  } catch (error) {
    post({ type: 'error', message: describeUsbError(error) });
  } finally {
    transport.close();
    tap?.close();
    await bulk.drain();
    try { if (device.opened) await handle?.radio.close(); }
    finally { if (device.opened) await device.close(); }
  }
}
