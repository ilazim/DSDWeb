// SPDX-License-Identifier: GPL-3.0-or-later
import { loadEngine, wavDecodeArgs } from './index';
import type { FromWorker, ToWorker } from './worker-messages';
import { channelsFor, pcmHeader, writePcm } from './pcm-ring';
import { createVisualWriter } from './visuals';
import { inbandArgs } from './inband-args';
import { policyArgs } from './policy-args';
import { sessionKeyArgs } from './session-keys';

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

async function run({ input, mode, moduleUrl, replayRate, audioRing, capturePcm, visualBuffer, visuals = true, keys, policy }: Extract<ToWorker, { type: 'start' }>) {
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
    visualWrite,
  });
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
    if (visualWrite && engine._dsdweb_capture_visuals) {
      captureVisuals = () => { if (canDecode) engine._dsdweb_capture_visuals?.(); };
      setVisualTimer();
    }
    const followArgs = policyArgs(policy, (path, bytes) => engine.FS.writeFile(path, bytes));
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
