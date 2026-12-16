// SPDX-License-Identifier: GPL-3.0-or-later
import type { AudibleCall, BandwidthMode } from '../protocol';
import { defaultReceiverId, type Role } from '../permissions';
import { CallTracker } from './gate';
import { ClientMix, type Frame, type MixStats } from './mix';
import { Resampler } from './resample';
import { frameMs, frameSamples, type TrackSink } from './sink';
import { negotiator, opusBitrate, type Negotiator } from './rtc';

/** The part of `HostConnection` the audio code uses. */
export interface AudioClient {
  readonly ready: boolean;
  readonly role: Role | undefined;
  readonly mode?: BandwidthMode;
  readonly peer: RTCPeerConnection | undefined;
  onReady(listener: () => void): void;
  onClose(listener: () => void): void;
  onRoleChange(listener: (role: Role) => void): void;
  onModeChange?(listener: (mode: BandwidthMode) => void): void;
  onRtc(listener: (message: { kind: 'answer'; sdp: string }) => void): void;
  sendRtc(sdp: string): boolean;
  publishAudible(delayMs: number, calls: readonly AudibleCall[]): boolean;
}

export interface HostAudioOptions {
  now?: () => number;
  /** Drive `tick()` yourself instead of with a 20 ms interval (tests). */
  manualTick?: boolean;
  createSink?: () => TrackSink;
  maxReadyFrames?: number;
}

export interface PcmFormat { sampleRate: number; channels: 1 | 2 }

interface Entry { client: AudioClient; mix: ClientMix; receiver: string; negotiate?: Negotiator }

/** One receiver's decoder audio: its own call tracker, resampler and framing carry. Nothing is shared between receivers. */
interface Pipe { tracker: CallTracker; resampler: Resampler; carry: Float32Array }

/**
 * Per-client audio on the host. Feed it the decoder's PCM and call frames; `attach` each connection.
 *
 * With several receivers each one feeds its own pipe (`forReceiver`). A client's mix only ever sees the frames of the receiver
 * it is attached to, so a client that picked receiver B never gets A's audio, and its gate, delay and track stay the same.
 *
 * Cost: one resample and one 20 ms framing per block for everybody. Each client then costs a gate check per frame,
 * a queue push when it passes, and one 20 ms `AudioData` write into its own Opus track (the browser's encoder is
 * the main per-client cost). Silence is written too, so the stream stays continuous, and negotiated with DTX so it is nearly free.
 */
export class HostAudio {
  readonly #entries = new Set<Entry>();
  readonly #pipes = new Map<string, Pipe>();
  readonly #now: () => number;
  readonly #options: HostAudioOptions;
  #timer?: ReturnType<typeof setInterval>;

  constructor(options: HostAudioOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
  }

  /** Pass as `onPcm` to `engine.start` (the default receiver). Only 8 kHz signed 16-bit PCM is accepted. */
  readonly onPcm = (bytes: Uint8Array, format: PcmFormat) => this.pushPcm(bytes, format);
  /** Pass to `engine.subscribe(['call'], ...)` (the default receiver). The unfiltered frame stays on the host. */
  readonly onCall = (frame: unknown) => this.pushCall(frame);

  /** The same two inputs for another receiver's engine. */
  forReceiver(receiver: string) {
    return {
      onPcm: (bytes: Uint8Array, format: PcmFormat) => this.pushPcm(bytes, format, receiver),
      onCall: (frame: unknown) => this.pushCall(frame, receiver),
    };
  }

  get clients(): number { return this.#entries.size; }

  stats(): MixStats[] { return [...this.#entries].map(({ mix }) => ({ ...mix.stats })); }

  droppedFrames(receiver: string): number {
    let dropped = 0;
    for (const entry of this.#entries) {
      if (entry.receiver !== receiver) continue;
      const stats = entry.mix.stats;
      dropped += stats.dropped + stats.sinkDropped + stats.overflowed + stats.skipped;
    }
    return dropped;
  }

  /** Clear input framing when a new decoder session starts; already-delayed audio can finish. */
  resetInput(receiver: string) { this.#pipes.delete(receiver); }

  #pipe(receiver: string): Pipe {
    let pipe = this.#pipes.get(receiver);
    if (!pipe) { pipe = { tracker: new CallTracker(), resampler: new Resampler(), carry: new Float32Array(0) }; this.#pipes.set(receiver, pipe); }
    return pipe;
  }

  pushCall(frame: unknown, receiver = defaultReceiverId) { this.#pipe(receiver).tracker.update(frame, this.#now()); }

  pushPcm(bytes: Uint8Array, format: PcmFormat, receiver = defaultReceiverId) {
    if (format.sampleRate !== 8000) return;
    const listeners = [...this.#entries].filter((entry) => entry.receiver === receiver);
    if (!listeners.length) return;
    const now = this.#now();
    const pipe = this.#pipe(receiver);
    const fresh = pipe.resampler.process(bytes, format.channels);
    const all = new Float32Array(pipe.carry.length + fresh.length);
    all.set(pipe.carry);
    all.set(fresh, pipe.carry.length);
    let offset = 0;
    const calls = pipe.tracker.current(now);
    while (all.length - offset >= frameSamples) {
      const samples = all.slice(offset, offset + frameSamples); // Shared by every client of this receiver, never written after this.
      offset += frameSamples;
      for (const { mix } of listeners) mix.offer(samples, calls, now);
    }
    pipe.carry = all.slice(offset);
    this.tick();
  }

  /** Writes due frames for every client. Runs on a 20 ms interval while clients are attached. */
  tick(now = this.#now()) {
    for (const { mix } of this.#entries) mix.tick(now);
  }

  /**
   * Starts serving a connection from `receiver`: a track once it is ready and its role may listen, updated on role changes.
   * Returns a detach function.
   */
  attach(client: AudioClient, receiver = defaultReceiverId): () => void {
    const entry: Entry = { client, mix: undefined as unknown as ClientMix, receiver };
    entry.mix = new ClientMix({
      createSink: this.#options.createSink,
      maxReadyFrames: this.#options.maxReadyFrames,
      onAudible: (delayMs, calls) => { client.publishAudible(delayMs, calls); },
      onTrack: (track) => { void entry.negotiate?.setTrack(track); },
    });
    const peer = client.peer;
    if (peer) {
      entry.negotiate = negotiator(peer, (sdp) => client.sendRtc(sdp));
      client.onRtc((message) => entry.negotiate?.answer(message.sdp));
    }
    this.#entries.add(entry);
    this.#start();
    const update = () => {
      if (!this.#entries.has(entry)) return;
      if (client.mode === 'text') {
        entry.mix.setRole(undefined);
        return;
      }
      void entry.negotiate?.setBitrate(client.mode === 'low' ? 16_000 : client.mode === 'audio' ? 24_000 : opusBitrate);
      entry.mix.setRole(client.role);
    };
    const start = () => {
      update();
      if (entry.mix.hasTrack && entry.mix.delayMs > 0) client.publishAudible(entry.mix.delayMs, []);
    };
    if (client.ready) start(); else client.onReady(start);
    client.onRoleChange(update);
    client.onModeChange?.(update);
    const detach = () => {
      if (!this.#entries.delete(entry)) return;
      entry.mix.close();
      entry.negotiate?.close();
      if (!this.#entries.size) this.#stop();
    };
    client.onClose(detach);
    return detach;
  }

  /**
   * Moves a client to another receiver. Audio still queued from the old one is discarded (it would otherwise play after the
   * switch), the audible label is cleared, and the same track carries the new receiver's audio.
   */
  setReceiver(client: AudioClient, receiver: string) {
    for (const entry of this.#entries) {
      if (entry.client !== client || entry.receiver === receiver) continue;
      entry.receiver = receiver;
      entry.mix.reset();
    }
  }

  close() {
    for (const entry of [...this.#entries]) { entry.mix.close(); entry.negotiate?.close(); }
    this.#entries.clear();
    this.#stop();
    this.#pipes.clear();
  }

  #start() {
    if (this.#timer || this.#options.manualTick) return;
    this.#timer = setInterval(() => this.tick(), frameMs);
  }

  #stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const pipe of this.#pipes.values()) { pipe.resampler.reset(); pipe.carry = new Float32Array(0); pipe.tracker.clear(); }
  }
}

export type { Frame };
