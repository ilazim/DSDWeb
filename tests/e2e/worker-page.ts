// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, openComplexRing, type EngineExit, type VoiceMode } from '@dsdweb/engine';

const engine = createEngine({ moduleUrl: '/packages/engine/dist/browser/dsd-neo.mjs' });

async function fetchBytes(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function decodeWorkerWav(fixture: string, mode: VoiceMode) {
  const data = await fetchBytes(`/build/test-results/wav/${fixture}.wav`);
  const messages: unknown[] = [];
  const log: string[] = [];
  const statuses: string[] = [];
  const catalog: { count?: number; hasQuit?: boolean } = {};
  const unsubscribe = engine.subscribe(['call', 'system', 'status'], (message) => messages.push(message));
  const unlog = engine.onLog((line) => log.push(line));
  const unstatus = engine.onStatus((status) => statuses.push(status));
  let unexit = () => {};
  try {
    const ended = new Promise<EngineExit>((resolve) => {
      unexit = engine.onExit(resolve);
    });
    const welcome = await engine.start({
      input: { kind: 'wav', data }, mode,
      async beforeDecode(command) {
        const response = await command('list_commands');
        if (!response.ok) throw new Error(response.error.message);
        catalog.count = response.commands.length;
        catalog.hasQuit = response.commands.some(({ name }) => name === 'quit');
      },
    });
    const exit = await ended;
    return { welcome, catalog, statuses, exit, messages, log: log.join('\n').replace(/\x1b\[[0-9;]*m/g, '') };
  } catch (error) {
    throw new Error(`${error}\n${log.join('\n')}`);
  } finally {
    unsubscribe();
    unlog();
    unstatus();
    unexit();
    await engine.stop();
  }
}

async function stopWorkerReplay(fixture: string) {
  const base = `/third_party/dsd-neo/tests/fixtures/iq/${fixture}`;
  const [data, sidecar] = await Promise.all([
    fetchBytes(`${base}.iq`), fetchBytes(`${base}.iq.json`).then((bytes) => new TextDecoder().decode(bytes)),
  ]);
  let unexit = () => {};
  try {
    const ended = new Promise<EngineExit>((resolve) => {
      unexit = engine.onExit(resolve);
    });
    await engine.start({ input: { kind: 'iq', data, sidecar }, mode: 'p25-phase1', replayRate: 'realtime' });
    const ping = await engine.command('ping');
    await Promise.all([engine.stop(), engine.stop()]);
    return { ping, exit: await ended };
  } finally {
    unexit();
    await engine.stop();
  }
}

async function policyPcm(fixture: string, followListedCsv?: string) {
  const base = `/third_party/dsd-neo/tests/fixtures/iq/${fixture}`;
  const [data, sidecar] = await Promise.all([
    fetchBytes(`${base}.iq`), fetchBytes(`${base}.iq.json`).then((bytes) => new TextDecoder().decode(bytes)),
  ]);
  let unexit = () => {};
  try {
    const ended = new Promise<EngineExit>((resolve) => { unexit = engine.onExit(resolve); });
    let nonzero = 0;
    await engine.start({
      input: { kind: 'iq', data, sidecar }, mode: 'p25-phase1',
      policy: { followListedCsv, skipEncrypted: true, muteEncrypted: true },
      onPcm(block) { for (const byte of block) if (byte) nonzero++; },
    });
    await ended;
    return nonzero;
  } finally {
    unexit();
    await engine.stop();
  }
}

async function playWorkerAudio(fixture: string, mode: VoiceMode, sampleRate: number) {
  const base = `/third_party/dsd-neo/tests/fixtures/iq/${fixture}`;
  const [data, sidecar] = await Promise.all([
    fetchBytes(`${base}.iq`), fetchBytes(`${base}.iq.json`).then((bytes) => new TextDecoder().decode(bytes)),
  ]);
  const context = new AudioContext({ sampleRate });
  let unexit = () => {};
  let capture: AudioWorkletNode | undefined;
  try {
    await context.resume();
    const gain = await engine.audio.attach(context);
    engine.audio.volume = 0.5;
    await context.audioWorklet.addModule('/tests/e2e/audio-capture.worklet.js');
    capture = new AudioWorkletNode(context, 'dsdweb-test-capture');
    gain.connect(capture).connect(context.destination);
    const ended = new Promise<EngineExit>((resolve) => { unexit = engine.onExit(resolve); });
    let bytes = 0;
    let sourcePeak = 0;
    let format;
    await engine.start({
      input: { kind: 'iq', data, sidecar }, mode, replayRate: 'realtime',
      onPcm(block, pcmFormat) {
        bytes += block.length;
        format = pcmFormat;
        const samples = new DataView(block.buffer, block.byteOffset, block.byteLength);
        for (let i = 0; i < block.length; i += 2) {
          sourcePeak = Math.max(sourcePeak, Math.abs(samples.getInt16(i, true)) / 32768);
        }
      },
    });
    const exit = await ended;
    const playedAtExit = engine.audio.stats.playedFrames;
    const deadline = performance.now() + 8_000;
    while (!engine.audio.stats.drained && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const rendered = await new Promise<{ peak: number; audibleFrames: number }>((resolve) => {
      capture!.port.onmessage = ({ data }) => resolve(data);
      capture!.port.postMessage('stats');
    });
    const stats = engine.audio.stats;
    engine.audio.muted = true;
    const mutedGain = gain.gain.value;
    engine.audio.muted = false;
    return { stats, bytes, format, rendered, sourcePeak, exit, playedAtExit, mutedGain, restoredGain: gain.gain.value };
  } finally {
    unexit();
    capture?.disconnect();
    capture?.port.close();
    await engine.stop();
    engine.audio.detach();
    await context.close();
  }
}

async function playComplexVoice() {
  const iq = await fetchBytes('/third_party/dsd-neo/tests/fixtures/iq/p25p1_c4fm_vc.iq');
  const log: string[] = [];
  const endLog = engine.onLog(line => log.push(line));
  let removeExit = () => {};
  try {
    const ended = new Promise<EngineExit>(resolve => { removeExit = engine.onExit(resolve); });
    const timeline: Array<{ state: string; generation: number; callId: string; slot: number | null; samplePos?: number }> = [];
    await engine.start({
      input: { kind: 'complex-ring', lane: 'voice-test', modulation: 'c4fm' }, mode: 'p25-phase1',
      onVoiceCall: event => timeline.push(event),
      onTaggedPcm: ({ generation, slot, callId, samples, samplePos }) => {
        if (samples.some(sample => sample !== 0)) timeline.push({ state: 'pcm', generation, slot, callId, samplePos });
      },
    });
    const ring = openComplexRing(engine.complexRing!);
    for (const generation of [1, 2]) {
      await engine.resetVoice(generation);
      for (let offset = 0; offset < iq.length; offset += 1920) {
        const samples = Float32Array.from(iq.subarray(offset, offset + 1920), byte => (byte - 127.5) / 127.5);
        if (!ring.write({ samples, samplePos: generation * 480_000 + offset / 2, generation })) {
          throw new Error('Live I/Q block dropped');
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    ring.close();
    return { exit: await ended, timeline };
  } catch (error) {
    throw new Error(`${error}\n${log.join('\n')}`);
  } finally {
    endLog();
    removeExit();
    await engine.stop();
  }
}

declare global {
  interface Window {
    decodeWorkerWav: typeof decodeWorkerWav;
    stopWorkerReplay: typeof stopWorkerReplay;
    playWorkerAudio: typeof playWorkerAudio;
    policyPcm: typeof policyPcm;
    playComplexVoice: typeof playComplexVoice;
  }
}

window.decodeWorkerWav = decodeWorkerWav;
window.stopWorkerReplay = stopWorkerReplay;
window.playWorkerAudio = playWorkerAudio;
window.policyPcm = policyPcm;
window.playComplexVoice = playComplexVoice;
