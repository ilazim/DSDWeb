// SPDX-License-Identifier: GPL-3.0-or-later
import { createPcmRing, pcmHeader, pcmRate, setPcmVoice, writePcm, type PcmChannels, type PcmRing } from './pcm-ring';

export interface EngineAudioStats {
  /** Decoder-rate frames written to the ring, including frames later dropped. */
  writtenFrames: number;
  /** Oldest decoder-rate frames dropped by the producer. */
  overrunFrames: number;
  /** Output-rate frames lost to starvation after priming; see AUDIO.md for sources without voice tracking. */
  underrunFrames: number;
  /** Output-rate frames rendered from PCM, including any silence in the source itself. */
  playedFrames: number;
  drained: boolean;
}

export interface EngineAudioGap {
  kind: 'idle' | 'voice-startup' | 'voice-underrun';
  startedAtMs: number;
  endedAtMs: number;
  lastPcmAtMs: number | null;
  voiceChangedAtMs: number | null;
  /** Queued 8 kHz frames when silence began. */
  bufferedFrames: number;
  /** Silent output frames at the context rate. */
  frames: number;
  sampleRate: number;
}

export interface EngineAudio {
  /** Attach before starting the decoder. Returns the volume node, already connected to destination. */
  attach(context: BaseAudioContext): Promise<GainNode>;
  detach(): void;
  volume: number;
  muted: boolean;
  readonly stats: EngineAudioStats;
  /** How full the playback ring is, 0 to 1 (0 with no session). Reading it costs two atomic loads. */
  readonly ringFill: number;
  /** Call-aware local playback timings; contains no call or receiver identifiers. */
  diagnostics(): {
    stats: EngineAudioStats;
    gaps: readonly EngineAudioGap[];
    missingPcmFrames: number;
    /** Output-rate frames included in stats.underrunFrames by the estimate without voice tracking. */
    estimatedUnderrunFrames: number;
  };
}

const loaded = new WeakMap<BaseAudioContext, Promise<void>>();
const prebufferFrames = pcmRate * 0.9;
const emptyStats: EngineAudioStats = { writtenFrames: 0, overrunFrames: 0, underrunFrames: 0, playedFrames: 0, drained: false };

/** Local playback for already-decoded mono PCM when there is no primary decoder worker. */
export function createPcmPlayback() {
  let playing = false;
  const { audio, begin } = createAudio(() => playing);
  return { audio, start() {
    if (playing) throw new Error('PCM playback is already running');
    const ring = begin(1, true);
    playing = true;
    let stopped = false;
    return {
      write(samples: Int16Array, missingPcm = false) {
        if (!ring || stopped) return;
        if (missingPcm) Atomics.add(ring.header, pcmHeader.missingPcm, samples.length);
        writePcm(ring, new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
      },
      setVoiceActive(active: boolean) { if (ring && !stopped) setPcmVoice(ring, active); },
      stop() {
        if (stopped) return;
        stopped = true;
        playing = false;
        if (ring) Atomics.store(ring.header, pcmHeader.ended, 1);
      },
    };
  } };
}

export function createAudio(isActive: () => boolean) {
  let graph: { context: BaseAudioContext; player: AudioWorkletNode; gain: GainNode } | undefined;
  let ring: PcmRing | undefined;
  let volume = 1;
  let muted = false;
  let attachment = 0;
  let run = 0;
  const gaps: EngineAudioGap[] = [];

  function disconnect() {
    if (!graph) return;
    graph.player.disconnect();
    graph.player.port.close();
    graph.gain.disconnect();
    graph = undefined;
  }

  function updateGain() {
    if (graph) graph.gain.gain.value = muted ? 0 : volume;
  }

  const audio: EngineAudio = {
    async attach(context) {
      if (graph?.context === context) return graph.gain;
      if (isActive()) throw new Error('Attach engine audio before starting a decoder session');
      if (!globalThis.crossOriginIsolated || !context.audioWorklet) {
        throw new Error('Engine audio needs AudioWorklet on a cross-origin isolated page');
      }
      const revision = ++attachment;
      let module = loaded.get(context);
      if (!module) {
        module = context.audioWorklet.addModule(new URL('./audio.worklet.js?no-inline', import.meta.url));
        loaded.set(context, module);
        void module.catch(() => loaded.delete(context));
      }
      await module;
      if (revision !== attachment || isActive()) throw new Error('Engine audio attachment was superseded');
      const player = new AudioWorkletNode(context, 'dsdweb-pcm', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      });
      const gain = context.createGain();
      disconnect();
      graph = { context, player, gain };
      player.port.onmessage = ({ data }: MessageEvent<{ run: number; gap: EngineAudioGap }>) => {
        if (graph?.player !== player || data.run !== run) return;
        gaps.push(data.gap);
        if (gaps.length > 256) gaps.shift();
      };
      updateGain();
      player.connect(gain).connect(context.destination);
      return gain;
    },
    detach() {
      attachment++;
      disconnect();
    },
    get volume() { return volume; },
    set volume(value) {
      if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError('Audio volume must be between 0 and 1');
      volume = value;
      updateGain();
    },
    get muted() { return muted; },
    set muted(value) { muted = value; updateGain(); },
    get ringFill() {
      const header = ring?.header;
      if (!header || !ring) return 0;
      const queued = (Atomics.load(header, pcmHeader.write) - Atomics.load(header, pcmHeader.read)) | 0;
      return Math.min(1, Math.max(0, queued / ring.frames.length));
    },
    get stats() {
      const header = ring?.header;
      if (!header) return { ...emptyStats };
      const load = (index: number) => Atomics.load(header, index) >>> 0;
      return {
        writtenFrames: load(pcmHeader.write), overrunFrames: load(pcmHeader.overrun),
        underrunFrames: load(pcmHeader.underrun), playedFrames: load(pcmHeader.played),
        drained: Boolean(load(pcmHeader.drained)),
      };
    },
    diagnostics() {
      const estimatedUnderrunFrames = ring ? Atomics.load(ring.header, pcmHeader.estimatedUnderrun) >>> 0 : 0;
      return { stats: audio.stats, gaps: structuredClone(gaps), estimatedUnderrunFrames,
        missingPcmFrames: ring ? Atomics.load(ring.header, pcmHeader.missingPcm) >>> 0 : 0 };
    },
  };

  return {
    audio,
    begin(channels: PcmChannels, external = false) {
      run++;
      gaps.length = 0;
      ring = graph ? createPcmRing(channels, external) : undefined;
      if (ring) graph?.player.port.postMessage({ run, ring, sourceRate: pcmRate, prebuffer: external ? pcmRate * 0.12 : prebufferFrames });
      return ring;
    },
  };
}
