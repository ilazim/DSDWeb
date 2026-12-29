// SPDX-License-Identifier: GPL-3.0-or-later
import type { InputRing } from '@dsdweb/shared';
import { closeRing, ringWriter, type RingDescriptor } from '@dsdweb/channelizer/ring';
import { createBulkReader, describeUsbError, openRadio, retryableControlError, sleep, usbControlFault,
  type UsbControlFailure, type UsbControlFault } from './rtl-device';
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

type ControlOperation = 'initial-tune' | 'retune' | 'sample-rate' | 'gain' | 'ppm' | 'agc' | 'direct-sampling' | 'bias-tee';
type ControlStage = 'drain' | 'tune' | 'reset-buffer' | 'apply-settings' | 'reopen' | 'restore-settings';
type RunStage = (name: ControlStage, action: () => Promise<void>) => Promise<void>;
type StageTiming = { stage: ControlStage; attempt: number; offsetMs: number; durationMs: number; fault?: UsbControlFault;
  transferFailures?: (UsbControlFailure & { count: number })[] };

/** Local timings only: no tune targets, serial numbers, register payloads or raw error strings. */
export interface RtlControlDiagnostic {
  operation: ControlOperation;
  startedAtMs: number;
  durationMs: number;
  outcome: 'applied' | 'failed' | 'cancelled';
  retries: number;
  reopens: number;
  stages: StageTiming[];
}

export type RtlMessage = { type: 'ready' } | { type: 'closed' }
  | { type: 'applied'; id: number; error?: string }
  | { type: 'status'; status: RtlStatus } | { type: 'error'; message: string }
  | { type: 'control-diagnostic'; diagnostic: RtlControlDiagnostic };

export interface RtlSetting { id: number; key: 'gainDb' | 'ppm' | 'biasTee' | 'autoPpm'; value: number | null | boolean }

interface RadioStart {
  serialNumber: string | null;
  sampleRate: number;
  autoPpm?: boolean;
  ppm?: number;
  rawTap?: RingDescriptor<'cu8'>;
}
export type RtlWorkerStart = RadioStart & (InputRing | {
  fixed: { centerHz: number; gainDb: number | null; biasTee: boolean };
  rawTap: RingDescriptor<'cu8'>;
});

export function closeRadioTransport(start: RtlWorkerStart) {
  if ('fixed' in start) closeRing(start.rawTap);
  else rtlTransport(start).close();
}

const rtlCommands: Partial<Record<number, ControlOperation>> = {
  1: 'retune', 2: 'sample-rate', 3: 'gain', 4: 'gain', 5: 'ppm', 8: 'agc', 9: 'direct-sampling', 14: 'bias-tee',
};

export async function runRadio(
  start: RtlWorkerStart, device: USBDevice, post: (message: RtlMessage) => void, open = openRadio,
  settings: RtlSetting[] = [],
) {
  const fixed = 'fixed' in start ? start.fixed : undefined;
  const transport = 'fixed' in start ? undefined : rtlTransport(start);
  const bulk = createBulkReader(device);
  const tap = start.rawTap && ringWriter(start.rawTap);
  const running = () => transport?.running ?? !tap?.closed;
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
  // The requested startup value is not yet known to be programmed on this USB handle.
  let appliedPpm: number | undefined;
  let bias = false;
  let agc = false;
  let direct = 0;
  let nextStatus = 0;
  // The decoder may resend its startup radio options on retune. Preserve explicit
  // worker-side controls until the session ends.
  // While auto-PPM is on, the decoder's 0x05 commands are its measurements and always apply.
  const overrides = new Set<RtlSetting['key']>();
  let transferFailures: StageTiming['transferFailures'];

  function controlFailed(failure: UsbControlFailure) {
    if (!transferFailures) return;
    const previous = transferFailures.find(item => item.direction === failure.direction && item.fault === failure.fault
      && item.retry === failure.retry);
    if (previous) previous.count++;
    else transferFailures.push({ ...failure, count: 1 });
  }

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
    // The decoder resends PPM before programming a capture retune. WebRTLSDR's
    // setter reprograms the demodulator, rate and old tuner center even for the
    // same value, before the following command moves to the actual new center.
    appliedPpm = undefined;
    await radio.setFrequencyCorrection(value);
    if (tap) {
      // WebRTLSDR reprograms both values internally on PPM changes but discards their returns.
      // Refresh the applied values before publishing a new capture epoch.
      if (requestedRate) status.sampleRate = await radio.setSampleRate(requestedRate);
      if (status.requestedFrequencyHz) status.frequencyHz = await radio.setCenterFrequency(status.requestedFrequencyHz);
    }
    await resetBuffer(radio);
    appliedPpm = ppm = status.ppm = value;
  }

  async function reopen() {
    appliedPpm = undefined;
    if (tap) resetCapture();
    if (device.opened) await device.close(); // The failed control pipe is not safe for tuner power-down writes.
    handle = await open(device, controlFailed);
  }

  async function restoreSettings(retune: boolean) {
    if (!handle) throw new Error('RTL-SDR is not open');
    if (tap) await handle.radio.setFrequencyCorrection(ppm);
    if (requestedRate) status.sampleRate = await handle.radio.setSampleRate(requestedRate);
    if (!tap) await handle.radio.setFrequencyCorrection(ppm);
    await handle.radio.setGain(manual ? gain : null);
    await handle.radio.setDirectSamplingMethod(direct);
    await handle.setDigitalAgc(agc);
    if (bias) await handle.radio.enableBiasTee(true);
    status.recoveries++;
    if (!retune && status.requestedFrequencyHz) {
      status.frequencyHz = await handle.radio.setCenterFrequency(status.requestedFrequencyHz);
      await handle.radio.resetBuffer();
    }
    appliedPpm = ppm;
  }

  async function runControl(operation: ControlOperation, apply: (stage: RunStage) => Promise<void>) {
    const startTime = performance.now();
    const stages: StageTiming[] = [];
    let outcome: RtlControlDiagnostic['outcome'] = 'cancelled';
    let attempt = 0;
    let reopens = 0;
    async function stage(name: ControlStage, action: () => Promise<void>) {
      const began = performance.now();
      const timing: StageTiming = { stage: name, attempt, offsetMs: Math.round(began - startTime), durationMs: 0 };
      transferFailures = [];
      try { await action(); }
      catch (error) { timing.fault = usbControlFault(error); throw error; }
      finally {
        timing.durationMs = Math.round(performance.now() - began);
        if (transferFailures.length) timing.transferFailures = transferFailures;
        transferFailures = undefined;
        stages.push(timing);
      }
    }

    try {
      // Drain all submitted bulk transfers before any writes to tuner/demodulator registers.
      await stage('drain', drain);
      while (running()) {
        try {
          if (attempt) {
            await stage('reopen', reopen);
            reopens++;
            await stage('restore-settings', () => restoreSettings(operation === 'retune' || operation === 'initial-tune'));
          }
          await apply(stage);
          outcome = 'applied';
          return;
        } catch (error) {
          if (!retryableControlError(error) || attempt >= 3) throw error;
          await sleep(150);
          if (!running()) return;
          attempt++;
        }
      }
    } catch (error) {
      outcome = 'failed';
      throw error;
    } finally {
      post({ type: 'control-diagnostic', diagnostic: { operation, startedAtMs: Math.round(performance.timeOrigin + startTime),
        durationMs: Math.round(performance.now() - startTime), outcome, retries: attempt, reopens, stages } });
    }
  }

  async function applyCommand(code: number, value: number) {
    const { radio, setDigitalAgc } = handle!;
    switch (code) {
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
  }

  async function tune(value: number, stage: RunStage) {
    const { radio } = handle!;
    await stage('tune', async () => { status.frequencyHz = await radio.setCenterFrequency(value); });
    await stage('reset-buffer', () => resetBuffer(radio));
    status.requestedFrequencyHz = value;
  }

  try {
    handle = await open(device, controlFailed);
    if (fixed) {
      await runControl('initial-tune', async stage => {
        const { radio } = handle!;
        await stage('apply-settings', async () => {
          await radio.setFrequencyCorrection(ppm);
          appliedPpm = ppm;
          status.sampleRate = await radio.setSampleRate(start.sampleRate);
          requestedRate = start.sampleRate;
          gain = fixed.gainDb ?? 0;
          manual = fixed.gainDb !== null;
          await radio.setGain(fixed.gainDb);
          bias = fixed.biasTee;
          if (bias) await radio.enableBiasTee(true);
        });
        await tune(fixed.centerHz, stage);
        if (!Number.isFinite(status.frequencyHz) || status.frequencyHz <= 0 || !Number.isFinite(status.sampleRate) || status.sampleRate <= 0) {
          throw new Error('RTL-SDR could not apply the fixed capture center and sample rate');
        }
      });
      if (!running()) return;
      post({ type: 'status', status: { ...status } });
    } else if (transport) {
      transport.write(new Uint8Array([82, 84, 76, 48, 0, 0, 0, handle.tuner === 'R828D' ? 6 : 5, 0, 0, 0, 29]));
      if (!transport.ready(start.sampleRate)) return;
    }
    post({ type: 'ready' });
    while (running()) {
      let command;
      while (running() && (command = transport?.command())) {
        const { code, value } = command;
        // Skip redundant writes before draining in-flight samples. Never use the
        // requested startup default as proof that a correction reached the handle.
        if (code === 5 && value === appliedPpm) {
          post({ type: 'status', status: { ...status } });
          continue;
        }
        const operation = code === 1 && !status.requestedFrequencyHz ? 'initial-tune' : rtlCommands[code];
        if (!operation) { await drain(); continue; }
        await runControl(operation, async stage => {
          if (code !== 1) return stage('apply-settings', () => applyCommand(code, value));
          await tune(value, stage);
        });
        if (code === 1 || code === 2 || code === 5) post({ type: 'status', status: { ...status } });
      }
      for (const setting of settings.splice(0)) {
        if (!running()) break;
        if (setting.key === 'autoPpm') {
          await drain();
          if (!running()) break;
          auto = Boolean(setting.value);
          if (auto) overrides.delete('ppm');
          post({ type: 'applied', id: setting.id });
          continue;
        }
        if (setting.key === 'ppm' && Number(setting.value) === appliedPpm) {
          auto = false;
          overrides.add('ppm');
          post({ type: 'applied', id: setting.id });
          continue;
        }
        try {
          const operation = setting.key === 'gainDb' ? 'gain' : setting.key === 'biasTee' ? 'bias-tee' : 'ppm';
          await runControl(operation, stage => stage('apply-settings', async () => {
            const { radio } = handle!;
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
          }));
          if (!running()) break;
          overrides.add(setting.key);
          post({ type: 'applied', id: setting.id });
        } catch (error) {
          post({ type: 'applied', id: setting.id, error: describeUsbError(error) });
        }
      }
      if (!running()) break;
      if (!requestedRate || !status.frequencyHz) { await sleep(4); continue; }
      const bytes = await bulk.read();
      status.bytesRead += bytes.length;
      if (transport && !transport.write(bytes)) status.droppedBytes += bytes.length;
      // Bulk endpoint bytes are unchanged, before the native widening/Fs/4 path.
      if (tap && bytes.length) {
        const step = start.rawTap!.blockSamples * 2;
        for (let i = 0; i < bytes.length; i += step) {
          const data = bytes.subarray(i, i + step);
          if (!tap.write(data, { samplePos, epoch, gap, rateHz: status.sampleRate, centerHz: status.frequencyHz }) && fixed) {
            status.droppedBytes += data.length;
          }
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
    transport?.close();
    tap?.close();
    await bulk.drain();
    try { if (device.opened) await handle?.radio.close(); }
    finally { if (device.opened) await device.close(); }
  }
}
