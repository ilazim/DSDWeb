// SPDX-License-Identifier: GPL-3.0-or-later
import { loadEngine, wavDecodeArgs } from './index';
import type { FromWorker, ToWorker } from './worker-messages';
import { beginPcmVoiceTracking, channelsFor, pcmHeader, setPcmVoice, writePcm } from './pcm-ring';
import { createVisualWriter } from './visuals';
import { inbandArgs } from './inband-args';
import { policyArgs } from './policy-args';
import { sessionKeyArgs } from './session-keys';
import { openComplexRing } from './complex-ring';
import type { VoiceCallEvent } from '@dsdweb/shared';

const worker = self as unknown as {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const inbound: Uint8Array[] = [];
let inboundBytes = 0;
let canDecode = false;
let finished = false;
let inputReady: (() => void) | undefined;
let visualTimer: ReturnType<typeof setInterval> | undefined;
let visualsWanted = true;
let captureVisuals: (() => void) | undefined;

function setVisualTimer() {
  clearInterval(visualTimer);
  visualTimer = undefined;
  if (visualsWanted && captureVisuals) visualTimer = setInterval(captureVisuals, 1000 / 30);
}

function finish(message: Extract<FromWorker, { type: 'exit' | 'error' }>) {
  if (finished) return;
  finished = true;
  clearInterval(visualTimer);
  worker.postMessage(message);
}

function read(target: Uint8Array): number {
  const head = inbound[0];
  if (!head) return -2; // No bytes available yet (not EOF).
  const count = Math.min(head.length, target.length);
  target.set(head.subarray(0, count));
  if (count === head.length) inbound.shift();
  else inbound[0] = head.subarray(count);
  inboundBytes -= count;
  return count;
}

async function run({ input, mode, moduleUrl, replayRate, audioRing, capturePcm, visualBuffer, visuals = true, keys, policy,
  taggedPcm, channelMapCsv, p25BandPlanCsv, hangtimeSeconds, modulation }: Extract<ToWorker, { type: 'start' }>) {
  visualsWanted = visuals;
  const frameBytes = channelsFor(mode) * 2;
  const buffer = new Uint8Array(160 * frameBytes); // Batch the MEMFS stdout callback into 20 ms blocks.
  let used = 0;
  function flushPcm() {
    const wholeBytes = used - (used % frameBytes);
    if (wholeBytes === 0) return;
    const block = buffer.subarray(0, wholeBytes);
    if (audioRing) writePcm(audioRing, block);
    if (capturePcm) {
      const bytes = block.slice();
      worker.postMessage({ type: 'pcm', bytes }, [bytes.buffer]);
    }
    buffer.copyWithin(0, wholeBytes, used);
    used -= wholeBytes;
  }

  // Replays and the RTL-SDR/rtl_tcp paths carry I/Q; WAV, microphone and PCM bridge input do not.
  const hasIq = input.kind === 'iq' || input.kind === 'rtl-sdr' || (input.kind === 'bridge' && input.options.mode === 'rtl-tcp');
  const visualWrite = hasIq && visualBuffer ? createVisualWriter(visualBuffer) : undefined;
  const lane = input.kind === 'complex-ring' ? input.lane : 'receiver';
  let voiceRing: ReturnType<typeof openComplexRing> | undefined;
  const trackedAudio = mode === 'dmr' ? audioRing : undefined;
  const audibleSlots = new Set<number>();
  const sessionId = taggedPcm ? crypto.randomUUID() : '';
  const calls = new Map<number, VoiceCallEvent>();
  function endCall(slot: number, reason: VoiceCallEvent['reason']) {
    const call = calls.get(slot);
    if (call) {
      calls.delete(slot);
      worker.postMessage({ type: 'voice-call', event: { ...call, state: 'end', reason, atMs: Date.now() } });
    }
  }
  const engine = await loadEngine(moduleUrl, {
    noExitRuntime: false,
    print: (text) => worker.postMessage({ type: 'log', text }),
    printErr: (text) => worker.postMessage({ type: 'log', text }),
    stdout: audioRing || capturePcm ? (byte) => {
      buffer[used++] = byte;
      if (used === buffer.length) flushPcm();
    } : () => {},
    onExit: (code) => {
      flushPcm();
      for (const slot of calls.keys()) endCall(slot, 'reset');
      if (audioRing) Atomics.store(audioRing.header, pcmHeader.ended, 1);
      finish({ type: 'exit', code });
    },
    onAbort: (reason) => finish({ type: 'error', message: String(reason) }),
    apiRead: read,
    apiWrite: (source) => {
      // TextDecoder cannot read a SharedArrayBuffer view. Copy before the C outbox is reused.
      const text = decoder.decode(source.slice(), { stream: true });
      if (text) worker.postMessage({ type: 'ndjson', text });
    },
    apiReady: () => canDecode,
    voiceGeneration: () => voiceRing?.generation ?? 0,
    visualWrite,
    voiceOutput: taggedPcm || trackedAudio ? (slot, epoch, generation, tg, src, enc, reason, samplePos, pcm, keyApplied = 0, algid = 0, keyId = 0) => {
      if (trackedAudio) {
        if (pcm) { beginPcmVoiceTracking(trackedAudio); audibleSlots.add(slot); }
        else audibleSlots.delete(slot);
        setPcmVoice(trackedAudio, audibleSlots.size > 0);
      }
      if (!taggedPcm) return;
      const callId = `${sessionId}:${generation}:${slot}:${epoch}`;
      const previous = calls.get(slot);
      if (!pcm) {
        if (previous?.callId === callId) endCall(slot, reason === 1 ? 'terminator' : reason === 2 ? 'timeout' : 'reset');
        return;
      }
      if (previous && previous.callId !== callId) endCall(slot, generation === previous.generation ? 'timeout' : 'reset');
      const event: VoiceCallEvent = {
        lane, generation, callId, slot: slot === 0 || slot === 1 ? slot : null,
        state: previous?.callId === callId ? 'update' : 'start', tg: tg || null, src: src || null,
        enc: enc < 0 ? null : Boolean(enc), decryptable: enc > 0 && keyApplied === 1,
        algid: enc > 0 && algid >= 0 && algid <= 255 ? algid : null, kid: enc > 0 && keyId >= 0 && keyId <= 65535 ? keyId : null,
        atMs: Date.now(),
      };
      if (event.state === 'start' || previous?.tg !== event.tg || previous.src !== event.src || previous.enc !== event.enc
        || previous.decryptable !== event.decryptable || previous.algid !== event.algid || previous.kid !== event.kid) {
        calls.set(slot, event);
        worker.postMessage({ type: 'voice-call', event });
      }
      const samples = pcm.slice();
      worker.postMessage({ type: 'tagged-pcm', block: { lane, generation, callId, slot: event.slot, samplePos, samples } },
        [samples.buffer]);
    } : undefined,
  });
  if (taggedPcm || trackedAudio) engine._dsd_web_voice_output_enable();
  engine.FS.mkdir('/work');
  engine.FS.chdir('/work');
  const args = wavDecodeArgs(mode, '/work/input.wav');
  const keyArgs = keys ? sessionKeyArgs(keys, (path, bytes) => engine.FS.writeFile(path, bytes)) : [];
  if (input.kind === 'wav') {
    engine.FS.writeFile('/work/input.wav', input.data);
  } else if (input.kind === 'iq') {
    const sidecar = JSON.parse(input.sidecar);
    // Use a fixed MEMFS filename; a host path in the original sidecar is not accessible here.
    const dataFile = typeof sidecar.data_file === 'string' && /\.wav$/i.test(sidecar.data_file) ? 'input.wav' : 'input.iq';
    sidecar.data_file = dataFile;
    engine.FS.writeFile(`/work/${dataFile}`, input.data);
    engine.FS.writeFile('/work/input.iq.json', encoder.encode(JSON.stringify(sidecar)));
    args.splice(-2, 2, '--iq-replay', '/work/input.iq.json', '--iq-replay-rate', replayRate ?? 'fast');
  } else if (input.kind === 'complex-ring') {
    const memory = engine.HEAPU8.buffer;
    if (!(memory instanceof SharedArrayBuffer)) throw new Error('Live inputs need shared wasm memory');
    const pointer = engine._dsd_web_complex_ring();
    voiceRing = openComplexRing({ memory, pointer });
    await new Promise<void>(resolve => {
      inputReady = resolve;
      worker.postMessage({ type: 'complex-ring', memory, pointer });
    });
    args.splice(-2, 2, '-i', 'web-complex');
    modulation ??= input.modulation;
  } else {
    const memory = engine.HEAPU8.buffer;
    if (!(memory instanceof SharedArrayBuffer)) throw new Error('Live inputs need shared wasm memory');
    const settings = input.kind === 'rtl-sdr' ? input.settings
      : input.kind === 'bridge' && input.options.mode === 'rtl-tcp' ? input.options.settings : undefined;
    const rigctl = input.kind === 'bridge' && input.options.mode === 'pcm' && input.options.rigctl;
    const pointer = settings ? engine._dsd_rtl_web_ring() : engine._dsd_web_pcm_ring();
    const rigctlPointer = rigctl ? engine._dsd_web_rigctl_ring() : undefined;
    await new Promise<void>(resolve => {
      inputReady = resolve;
      worker.postMessage({ type: 'input-ring', memory, pointer, rigctlPointer });
    });
    if (!settings) {
      args.splice(-2, 2, '-i', '-', '-s', '48000');
      if (rigctl) args.push('-U', '45320');
    } else {
      const { frequencyHz, gainDb, ppm, biasTee, autoPpm } = settings;
      const host = input.kind === 'bridge' ? 'webbridge' : 'webusb';
      args.splice(-2, 2, '-i', `rtltcp:${host}:12340:${frequencyHz}:${gainDb ?? 0}:${ppm}:48:0:2:bias=${biasTee ? 'on' : 'off'}`);
      if (autoPpm) args.push('--auto-ppm');
      args.push(...inbandArgs(settings));
    }
  }
  try {
    if (modulation) args.push(modulation === 'cqpsk' ? '-mq' : '-mc');
    if (visualWrite && engine._dsdweb_capture_visuals) {
      captureVisuals = () => { if (canDecode) engine._dsdweb_capture_visuals?.(); };
      setVisualTimer();
    }
    const followArgs = policyArgs(policy, (path, bytes) => engine.FS.writeFile(path, bytes));
    if (channelMapCsv) {
      engine.FS.writeFile('/work/channels.csv', encoder.encode(channelMapCsv));
      args.push('-C', '/work/channels.csv');
    }
    if (p25BandPlanCsv) {
      engine.FS.writeFile('/work/band-plan.csv', encoder.encode(p25BandPlanCsv));
      args.push('--p25-bandplan', '/work/band-plan.csv');
    }
    if (hangtimeSeconds !== undefined) args.push('-t', String(hangtimeSeconds));
    engine.callMain([...args, ...keyArgs, ...followArgs, '--api', '1']); // Enables the private worker session; no port is bound.
  } catch (error) {
    if (!(error instanceof Object && 'name' in error && error.name === 'ExitStatus')) throw error;
  }
}

worker.onmessage = ({ data }) => {
  if (finished) return;
  switch (data.type) {
    case 'start':
      void run(data).catch((error) => finish({ type: 'error', message: String(error) }));
      break;
    case 'decode':
      canDecode = true;
      break;
    case 'visuals':
      visualsWanted = data.enabled;
      setVisualTimer();
      break;
    case 'input-ready':
      inputReady?.();
      inputReady = undefined;
      break;
    case 'ndjson': {
      const bytes = encoder.encode(data.text);
      if (inboundBytes + bytes.length > 1024 * 1024) {
        finish({ type: 'error', message: 'Engine request mailbox exceeded 1 MiB' });
        break;
      }
      inbound.push(bytes);
      inboundBytes += bytes.length;
      break;
    }
  }
};
