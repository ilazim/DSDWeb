// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, type EngineExit } from '@dsdweb/engine';
import { detectInputCapabilities, openMicrophone, RtlSdrInput } from '@dsdweb/inputs';

function newEngine() {
  return createEngine({ moduleUrl: '/packages/engine/dist/browser/dsd-neo.mjs' });
}

async function microphoneReplay() {
  const engine = newEngine();
  const microphone = await openMicrophone();
  let call: { tg: number; src: number } | undefined;
  let exit: EngineExit | undefined;
  let pcmBytes = 0;
  let peak = 0;
  const log: string[] = [];
  engine.onLog(line => log.push(line));
  engine.onExit(value => { exit = value; });
  engine.subscribe(['call'], message => {
    const slot = message.slots.find(slot => slot.kind === 2 && slot.tg_id === 1 && slot.src_id === 1);
    if (slot) call = { tg: slot.tg_id, src: slot.src_id };
  });
  try {
    await engine.start({ input: microphone, mode: 'p25-phase1', onPcm: bytes => { pcmBytes += bytes.length; } });
    const deadline = performance.now() + 10_000;
    while ((!call || !pcmBytes) && !exit && performance.now() < deadline) {
      peak = Math.max(peak, microphone.level.peak);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    microphone.inverted = true;
    await engine.stop();
    return { call, exit, pcmBytes, peak, inverted: microphone.inverted, level: microphone.level, log: log.join('\n') };
  } finally {
    await engine.stop();
    await microphone.close();
  }
}

async function startRadio(hardware = false) {
  const engine = newEngine();
  const settings = { frequencyHz: 390_450_000, gainDb: 28, ppm: 46, sampleRate: 1_152_000, biasTee: !hardware };
  const radio = hardware ? new RtlSdrInput((await RtlSdrInput.getDevices())[0], settings)
    : new RtlSdrInput({ serialNumber: 'test' }, settings,
      () => new Worker(new URL('./fake-radio.worker.ts', import.meta.url), { type: 'module' }));
  let exit: EngineExit | undefined;
  let p25Frames = 0;
  const log: string[] = [];
  engine.onExit(value => { exit = value; });
  engine.onLog(line => {
    if (/Sync:.*P25p1/i.test(line)) p25Frames++;
    log.push(line.replace(/\x1b\[[0-9;]*m/g, ''));
    if (log.length > 80) log.shift();
  });
  const snapshot = () => ({ radio: radio.status, controlDiagnostics: radio.controlDiagnostics, error: radio.error, exit, p25Frames, log: [...log] });
  const stop = async () => { await engine.stop(); await radio.close(); return snapshot(); };
  window.liveRadio = { snapshot, tune: hz => radio.setFrequency(hz), stop, async changeSettings() {
    await radio.setGain(null);
    await radio.setGain(27);
    await radio.setPpm(45);
    await radio.setBiasTee(true);
  } };
  try {
    await engine.start({ input: radio, mode: 'p25-phase1' });
  } catch (error) {
    await stop();
    throw new Error(`${error}\n${log.join('\n')}`);
  }
}

declare global {
  interface Window {
    microphoneReplay: typeof microphoneReplay;
    startRadio: typeof startRadio;
    liveRadio: {
      snapshot(): { radio: RtlSdrInput['status']; controlDiagnostics: RtlSdrInput['controlDiagnostics'];
        error?: string; exit?: EngineExit; p25Frames: number; log: string[] };
      tune(hz: number): Promise<void>;
      changeSettings(): Promise<void>;
      stop(): Promise<ReturnType<Window['liveRadio']['snapshot']>>;
    };
    inputCapabilities: ReturnType<typeof detectInputCapabilities>;
  }
}

window.microphoneReplay = microphoneReplay;
window.startRadio = startRadio;
window.inputCapabilities = detectInputCapabilities();
