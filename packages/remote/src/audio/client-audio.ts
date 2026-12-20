// SPDX-License-Identifier: GPL-3.0-or-later
import type { AudibleCall } from '../protocol';

/** The part of `ClientConnection` the playback code uses. */
export interface AudioSession {
  readonly peer: RTCPeerConnection | undefined;
  onRtcOffer(listener: (sdp: string) => void): void;
  sendRtcAnswer(sdp: string): void;
  onAudible(listener: (frame: { delayMs: number; calls: AudibleCall[]; encrypted?: number }) => void): void;
  onClose(listener: (reason: string) => void): void;
}

export interface AudioStats {
  /** An audio track is being received. */
  active: boolean;
  packetsReceived: number;
  packetsLost: number;
  /** Samples the decoder made up for lost packets, and how many times. */
  concealedSamples: number;
  concealmentEvents: number;
  totalSamples: number;
  /** Average time a sample waited in the jitter buffer, in ms. */
  jitterBufferMs: number;
  /** Listener delay the host applies to this role, in ms. */
  listenerDelayMs: number;
  /** Listener delay plus jitter buffer: roughly how far behind the radio what you hear is. */
  totalDelayMs: number;
}

export interface Playing {
  calls: AudibleCall[];
  delayMs: number;
  /** Encrypted calls with a key applied that are audible but not listed (the role has no Encryption metadata). A bare count. */
  encrypted?: number;
}

export interface ClientAudioOptions {
  /** Defaults to a new AudioContext. Resume it from a user gesture (`resume()`). */
  context?: AudioContext;
  volume?: number;
  muted?: boolean;
}

/**
 * Plays the host's audio track with volume and mute, measures its level, and reports which calls are audible now.
 * The host sends the audible calls when the matching audio leaves it (after the listener delay), so showing them
 * on arrival keeps label and sound together; the playout buffer is added on top.
 */
export class ClientAudio {
  readonly #session: AudioSession;
  readonly #context: AudioContext;
  readonly #gain: GainNode;
  readonly #analyser: AnalyserNode;
  readonly #element: HTMLAudioElement;
  readonly #samples: Float32Array<ArrayBuffer>;
  readonly #listeners = new Set<(playing: Playing) => void>();
  readonly #taps = new Set<AudioNode>();
  #source?: MediaStreamAudioSourceNode;
  #volume: number;
  #muted: boolean;
  #delayMs = 0;
  #jitterMs = 0;
  #playing: Playing = { calls: [], delayMs: 0 };
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(session: AudioSession, options: ClientAudioOptions = {}) {
    this.#session = session;
    this.#context = options.context ?? new AudioContext();
    this.#volume = clamp01(options.volume ?? 1);
    this.#muted = options.muted ?? false;
    this.#gain = this.#context.createGain();
    this.#analyser = this.#context.createAnalyser();
    this.#analyser.fftSize = 2048;
    this.#samples = new Float32Array(this.#analyser.fftSize);
    this.#gain.connect(this.#context.destination);
    // Chrome only decodes a remote stream that is also attached to a media element, so the element is muted
    // and the Web Audio graph does the playing.
    this.#element = new Audio();
    this.#element.muted = true;
    this.#applyGain();
    session.peer?.addEventListener('track', ({ track, streams }) => {
      if (track.kind !== 'audio' || this.#closed) return;
      const stream = streams[0] ?? new MediaStream([track]);
      this.#source?.disconnect();
      this.#element.srcObject = stream;
      this.#source = this.#context.createMediaStreamSource(stream);
      this.#source.connect(this.#analyser);
      this.#source.connect(this.#gain);
      for (const node of this.#taps) this.#source.connect(node);
    });
    session.onRtcOffer((sdp) => { void this.#answer(sdp); });
    session.onAudible(({ delayMs, calls, encrypted }) => this.#audible(delayMs, calls, encrypted));
    session.onClose(() => this.close());
  }

  get volume() { return this.#volume; }
  set volume(value: number) { this.#volume = clamp01(value); this.#applyGain(); }
  get muted() { return this.#muted; }
  set muted(value: boolean) { this.#muted = value; this.#applyGain(); }
  get playing(): Playing { return this.#playing; }
  get state(): AudioContextState { return this.#context.state; }
  get hasTrack() { return this.#source !== undefined; }

  get context(): AudioContext { return this.#context; }

  resume() { return this.#context.resume(); }

  /** Feeds the received audio, before volume and mute, to another node of the same context (a recorder). Returns an undo function. */
  tap(node: AudioNode): () => void {
    this.#taps.add(node);
    this.#source?.connect(node);
    return () => { this.#taps.delete(node); try { this.#source?.disconnect(node); } catch { /* Already disconnected. */ } };
  }

  onPlaying(listener: (playing: Playing) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Drops labels still waiting for the playout buffer when switching receivers. */
  clearPlaying() {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#playing = { calls: [], delayMs: this.#delayMs };
  }

  /** RMS of the last 2048 samples as played, before volume and mute: 0 for silence. */
  level(): number {
    this.#analyser.getFloatTimeDomainData(this.#samples);
    let sum = 0;
    for (const sample of this.#samples) sum += sample * sample;
    return Math.sqrt(sum / this.#samples.length);
  }

  async stats(): Promise<AudioStats> {
    const empty: AudioStats = {
      active: false, packetsReceived: 0, packetsLost: 0, concealedSamples: 0, concealmentEvents: 0, totalSamples: 0,
      jitterBufferMs: 0, listenerDelayMs: this.#delayMs, totalDelayMs: this.#delayMs,
    };
    const peer = this.#session.peer;
    if (!peer || !this.#source) return empty;
    const report = await peer.getStats();
    for (const stat of report.values()) {
      if (stat.type !== 'inbound-rtp' || stat.kind !== 'audio') continue;
      const emitted = Number(stat.jitterBufferEmittedCount ?? 0);
      const jitterBufferMs = emitted ? Number(stat.jitterBufferDelay ?? 0) / emitted * 1000 : 0;
      this.#jitterMs = jitterBufferMs;
      return {
        active: true, packetsReceived: Number(stat.packetsReceived ?? 0), packetsLost: Number(stat.packetsLost ?? 0),
        concealedSamples: Number(stat.concealedSamples ?? 0), concealmentEvents: Number(stat.concealmentEvents ?? 0),
        totalSamples: Number(stat.totalSamplesReceived ?? 0), jitterBufferMs, listenerDelayMs: this.#delayMs,
        totalDelayMs: this.#delayMs + jitterBufferMs,
      };
    }
    return empty;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#source?.disconnect();
    this.#element.srcObject = null;
    void this.#context.close().catch(() => undefined);
    this.#listeners.clear();
  }

  #applyGain() { this.#gain.gain.value = this.#muted ? 0 : this.#volume; }

  #audible(delayMs: number, calls: AudibleCall[], encrypted?: number) {
    this.#delayMs = delayMs;
    const show = () => {
      this.#timers.delete(timer);
      this.#playing = { calls, delayMs, ...(encrypted ? { encrypted } : {}) };
      this.#listeners.forEach((listener) => listener(this.#playing));
    };
    const timer = setTimeout(show, Math.min(Math.max(this.#jitterMs, 0), 1000));
    this.#timers.add(timer);
  }

  async #answer(sdp: string) {
    const peer = this.#session.peer;
    if (!peer || this.#closed) return;
    try {
      await peer.setRemoteDescription({ type: 'offer', sdp });
      await peer.setLocalDescription(await peer.createAnswer());
      this.#session.sendRtcAnswer(peer.localDescription!.sdp);
    } catch { /* A failed negotiation leaves the data channels working; the stats show no track. */ }
  }
}

const clamp01 = (value: number) => Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), 1);
