// SPDX-License-Identifier: GPL-3.0-or-later
import type { InputRing, LiveAudioSource } from '@dsdweb/shared';

export interface MicrophoneInput extends LiveAudioSource {
  inverted: boolean;
  readonly level: { peak: number; clipping: boolean; droppedSamples: number };
  close(): Promise<void>;
}

export async function openMicrophone(deviceId?: string): Promise<MicrophoneInput> {
  if (!globalThis.crossOriginIsolated) throw new Error('Live audio needs cross-origin isolation');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    sampleRate: 48000, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  } });
  let context: AudioContext | undefined;
  try {
    context = new AudioContext({ sampleRate: 48000 });
    await context.audioWorklet.addModule(new URL('./microphone.worklet.js?no-inline', import.meta.url));
    await context.resume();
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    await context?.close();
    throw error;
  }
  const capture = context;
  let graph: { source: MediaStreamAudioSourceNode; node: AudioWorkletNode; header: Int32Array } | undefined;
  let lastHeader: Int32Array | undefined;
  let inverted = false;
  let closed = false;

  function detach() {
    if (!graph) return;
    const { source, node, header } = graph;
    graph = undefined;
    Atomics.store(header, 2, 2);
    Atomics.add(header, 3, 1);
    Atomics.notify(header, 3);
    source.disconnect();
    node.disconnect();
    node.port.close();
  }
  stream.getAudioTracks()[0]?.addEventListener('ended', detach);

  return {
    kind: 'microphone',
    async attach({ memory, pointer }: InputRing) {
      if (closed || graph || !stream.getAudioTracks().some(track => track.readyState === 'live')) {
        throw new Error('Microphone is closed or already attached');
      }
      const header = new Int32Array(memory, pointer, 8);
      const source = capture.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(capture, 'dsdweb-microphone', {
        channelCount: 1, channelCountMode: 'explicit',
        processorOptions: { memory, pointer },
      });
      lastHeader = header;
      Atomics.store(header, 7, Number(inverted));
      Atomics.store(header, 2, 1);
      graph = { source, node, header };
      source.connect(node).connect(capture.destination); // The processor's output is silent.
    },
    detach,
    get inverted() { return inverted; },
    set inverted(value) { inverted = value; if (graph) Atomics.store(graph.header, 7, Number(value)); },
    get level() {
      const header = lastHeader;
      return header ? { peak: Atomics.load(header, 4) / 32768, clipping: Boolean(Atomics.load(header, 5)),
        droppedSamples: Atomics.load(header, 6) >>> 0 } : { peak: 0, clipping: false, droppedSamples: 0 };
    },
    async close() {
      if (closed) return;
      closed = true;
      detach();
      stream.getTracks().forEach(track => track.stop());
      await capture.close();
    },
  };
}
