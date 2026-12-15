// SPDX-License-Identifier: GPL-3.0-or-later
import type { AudibleCall } from '../protocol';
import type { Role } from '../permissions';
import { CallTracker } from './gate';
import { ClientMix, type Frame, type MixStats } from './mix';
import { Resampler } from './resample';
import { frameMs, frameSamples, type TrackSink } from './sink';
import { negotiator, type Negotiator } from './rtc';

/** The part of `HostConnection` the audio code uses. */
export interface AudioClient {
  readonly ready: boolean;
  readonly role: Role | undefined;
  readonly peer: RTCPeerConnection | undefined;
  onReady(listener: () => void): void;
  onClose(listener: () => void): void;
  onRoleChange(listener: (role: Role) => void): void;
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

interface Entry { client: AudioClient; mix: ClientMix; negotiate?: Negotiator }

/**
 * Per-client audio on the host. Feed it the decoder's PCM and call frames; `attach` each connection.
 *
 * Cost: one resample and one 20 ms framing per block for everybody. Each client then costs a gate check per frame,
 * a queue push when it passes, and one 20 ms `AudioData` write into its own Opus track (the browser's encoder is
 * the main per-client cost). Silence is written too, so the stream stays continuous, and negotiated with DTX so it is nearly free.
 */
export class HostAudio {
  readonly #entries = new Set<Entry>();
  readonly #tracker = new CallTracker();
  readonly #resampler = new Resampler();
  readonly #now: () => number;
  readonly #options: HostAudioOptions;
  #carry = new Float32Array(0);
  #timer?: ReturnType<typeof setInterval>;

  constructor(options: HostAudioOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
  }

  /** Pass as `onPcm` to `engine.start`. Only 8 kHz signed 16-bit PCM is accepted. */
  readonly onPcm = (bytes: Uint8Array, format: PcmFormat) => this.pushPcm(bytes, format);
  /** Pass to `engine.subscribe(['call'], ...)`. The unfiltered frame stays on the host. */
  readonly onCall = (frame: unknown) => this.pushCall(frame);

  get clients(): number { return this.#entries.size; }

  stats(): MixStats[] { return [...this.#entries].map(({ mix }) => ({ ...mix.stats })); }

  pushCall(frame: unknown) { this.#tracker.update(frame, this.#now()); }

  pushPcm(bytes: Uint8Array, format: PcmFormat) {
    if (format.sampleRate !== 8000 || !this.#entries.size) return;
    const now = this.#now();
    const fresh = this.#resampler.process(bytes, format.channels);
    const all = new Float32Array(this.#carry.length + fresh.length);
    all.set(this.#carry);
    all.set(fresh, this.#carry.length);
    let offset = 0;
    const calls = this.#tracker.current(now);
    while (all.length - offset >= frameSamples) {
      const samples = all.slice(offset, offset + frameSamples); // Shared by every client, never written after this.
      offset += frameSamples;
      for (const { mix } of this.#entries) mix.offer(samples, calls, now);
    }
    this.#carry = all.slice(offset);
    this.tick();
  }

  /** Writes due frames for every client. Runs on a 20 ms interval while clients are attached. */
  tick(now = this.#now()) {
    for (const { mix } of this.#entries) mix.tick(now);
  }

  /** Starts serving a connection: a track once it is ready and its role may listen, updated on role changes. Returns a detach function. */
  attach(client: AudioClient): () => void {
    const entry: Entry = { client, mix: undefined as unknown as ClientMix };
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
    const start = () => { if (client.role) entry.mix.setRole(client.role); };
    if (client.ready) start(); else client.onReady(start);
    client.onRoleChange((role) => entry.mix.setRole(role));
    const detach = () => {
      if (!this.#entries.delete(entry)) return;
      entry.mix.close();
      entry.negotiate?.close();
      if (!this.#entries.size) this.#stop();
    };
    client.onClose(detach);
    return detach;
  }

  close() {
    for (const entry of [...this.#entries]) { entry.mix.close(); entry.negotiate?.close(); }
    this.#entries.clear();
    this.#stop();
    this.#carry = new Float32Array(0);
    this.#tracker.clear();
  }

  #start() {
    if (this.#timer || this.#options.manualTick) return;
    this.#timer = setInterval(() => this.tick(), frameMs);
  }

  #stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#resampler.reset();
  }
}

export type { Frame };
