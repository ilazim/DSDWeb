// SPDX-License-Identifier: GPL-3.0-or-later
import { hasPermission, type Role } from '../permissions';
import { defaultReceivePreferences, type ReceivePreferences } from '../protocol';
import { clampDelayMs, compileGate, DelayLine, type CallInfo } from './gate';
import { createTrackSink, frameMs, frameSamples, type TrackSink } from './sink';

/** One 20 ms block of mono 48 kHz audio and the calls on the air when it arrived. The samples are shared by all clients and never written. */
export interface Frame { samples: Float32Array; calls: readonly CallInfo[]; priority?: number }
type QueuedFrame = { sources: readonly Frame[]; at: number };

export interface MixOptions {
  /** Called when the client gains or loses its audio track. */
  onTrack(track: MediaStreamTrack | undefined): void;
  /** Called when the set of audible calls changes, in step with the audio leaving the host. */
  onAudible(delayMs: number, calls: readonly CallInfo[]): void;
  createSink?: () => TrackSink;
  /** Most frames waiting for their output slot; older ones are dropped. */
  maxReadyFrames?: number;
  /** Silence this long after the last audible frame clears the audible calls. */
  audibleHoldMs?: number;
}

export interface MixStats { written: number; silent: number; gated: number; dropped: number; sinkDropped: number; overflowed: number; skipped: number }

const silence = new Float32Array(frameSamples);
// Shared PCM references, not a voice-decoder limit. Oldest ticks go first under backlog pressure.
const maxDelayedSources = 32_768;

/**
 * One client's audio: the gate for its role, the listener delay, and the track it is written to.
 * Per frame it costs a gate check and a queue push; the samples are not copied until they reach the track.
 */
export class ClientMix {
  #role?: Role;
  #preferences: ReceivePreferences = defaultReceivePreferences;
  #gate = compileGate(undefined);
  #line = new DelayLine<QueuedFrame>(0, { maxWeight: maxDelayedSources });
  #ready: QueuedFrame[] = [];
  #sink?: TrackSink;
  #outAt?: number;
  #signature = '';
  #audibleAt = 0;
  #sent = false;
  #written = 0;
  #winner?: string;
  readonly #options: MixOptions;
  readonly stats: MixStats = { written: 0, silent: 0, gated: 0, dropped: 0, sinkDropped: 0, overflowed: 0, skipped: 0 };

  constructor(options: MixOptions) { this.#options = options; }

  get hasTrack() { return this.#sink !== undefined; }
  get delayMs() { return this.#line.delayMs; }
  get queuedMs() { return this.#line.queuedMs + this.#ready.length * frameMs; }

  /** Applies a role at once: revoke queued audio and re-time it before anything else reaches the track. */
  setRole(role: Role | undefined) {
    const previousDelay = this.delayMs;
    this.#role = role;
    this.#gate = compileGate(role, this.#preferences.selection);
    this.#line.setDelay(clampDelayMs(role?.delaySeconds));
    const listens = Boolean(role && hasPermission(role, 'audio.listen'));
    if (listens && !this.#sink) {
      this.#sink = (this.#options.createSink ?? createTrackSink)();
      this.#outAt = undefined;
      this.#options.onTrack(this.#sink.track);
    } else if (!listens && this.#sink) {
      this.#drop();
      this.#options.onTrack(undefined);
    } else if (listens) {
      this.#prune((source) => this.accepts(source.calls));
      if (this.#sent && this.delayMs !== previousDelay) {
        if (this.delayMs > previousDelay) this.#clearAudible();
        else this.#sendAudible(this.#lastSources.flatMap((source) => source.calls));
      }
    }
  }

  setPreferences(preferences: ReceivePreferences) {
    this.#preferences = preferences;
    this.#gate = compileGate(this.#role, preferences.selection);
    this.#prune((source) => this.accepts(source.calls));
    this.refreshAudible();
  }

  refreshAudible() {
    if (this.#sink && this.#sent) this.#sendAudible(this.#lastSources.flatMap(({ calls }) => calls));
  }

  revokeSource(callId: string) {
    this.#prune((source) => !source.calls.some((call) => call.callId === callId));
  }

  accepts(calls: readonly CallInfo[]) { return this.#sink !== undefined && this.#gate(calls).pass; }

  #prune(allowed: (source: Frame) => boolean) {
    const prune = (frame: QueuedFrame) => {
      frame.sources = frame.sources.filter(allowed);
      return frame.sources.length === 0;
    };
    this.stats.gated += this.#line.discard(prune, (frame) => frame.sources.length);
    const kept = this.#ready.filter((frame) => !prune(frame));
    this.stats.gated += this.#ready.length - kept.length;
    this.#ready = kept;
    const audible = this.#lastSources.filter(allowed);
    if (audible.length !== this.#lastSources.length) this.#setAudible(audible);
  }

  /** Offers a frame as it arrived. It is kept only if this client's gate lets it through. */
  offer(samples: Float32Array, calls: readonly CallInfo[], at: number) {
    this.offerSources([{ samples, calls }], at);
  }

  offerSources(sources: readonly Frame[], at: number) {
    if (!this.#sink) return;
    const allowed = sources.filter((source) => this.accepts(source.calls));
    if (!allowed.length) { this.stats.gated++; return; }
    this.#line.push({ sources: allowed, at }, at, frameMs, allowed.length);
  }

  /** Writes the frames that are due at `now`: delayed audio when its time has come, silence otherwise. */
  tick(now: number) {
    const sink = this.#sink;
    if (!sink) return;
    for (const frame of this.#line.release(now)) {
      frame.sources = frame.sources.filter((source) => this.accepts(source.calls));
      if (frame.sources.length) this.#ready.push(frame); else this.stats.gated++;
    }
    const maxReady = this.#options.maxReadyFrames ?? 100;
    while (this.#ready.length > maxReady) { this.#ready.shift(); this.stats.dropped++; }
    let outAt: number = this.#outAt === undefined || now - this.#outAt > 1000 ? now - frameMs : this.#outAt;
    while (outAt + frameMs <= now) {
      const slot: number = outAt + frameMs;
      // Frames already in the ready queue may have been released under a shorter delay.
      const next = this.#ready[0];
      const frame = next && slot >= next.at + this.delayMs ? this.#ready.shift() : undefined;
      const sources = this.#contributors(frame);
      const accepted = sink.write(this.#samples(sources), slot);
      if (!accepted) this.stats.sinkDropped++;
      this.#written++;
      this.stats.written = this.#written;
      if (accepted && sources.length) {
        this.#audibleAt = slot;
        this.#setAudible(sources);
      } else {
        if (!sources.length) this.stats.silent++;
        if (slot - this.#audibleAt > (this.#options.audibleHoldMs ?? 500)) this.#clearAudible();
      }
      outAt = slot;
    }
    this.#outAt = outAt;
    this.stats.overflowed = this.#line.overflowed;
    this.stats.skipped = this.#line.skipped;
  }

  #contributors(frame: QueuedFrame | undefined): readonly Frame[] {
    const allowed = frame?.sources.filter((source) => this.accepts(source.calls)) ?? [];
    if (this.#preferences.audioMode === 'mix' || !allowed.length) return allowed;
    let winner = allowed[0]!;
    for (const candidate of allowed.slice(1)) {
      const rank = candidate.priority ?? 0;
      const winningRank = winner.priority ?? 0;
      if (rank > winningRank || (rank === winningRank && this.#winner !== undefined && candidate.calls[0]?.callId === this.#winner)) {
        winner = candidate;
      }
    }
    this.#winner = winner.calls[0]?.callId;
    return [winner];
  }

  #samples(sources: readonly Frame[]): Float32Array {
    if (sources.length < 2) return sources[0]?.samples ?? silence;
    const out = new Float32Array(frameSamples);
    for (let index = 0; index < frameSamples; index++) {
      let sum = 0;
      for (const source of sources) sum += source.samples[index]!;
      out[index] = Math.max(-1, Math.min(1, sum / sources.length));
    }
    return out;
  }

  close() { this.#drop(); }

  /** Forgets everything queued and tells the client nothing is audible now. The track stays. */
  reset() {
    this.#line.clear();
    this.#ready = [];
    this.#outAt = undefined;
    this.#winner = undefined;
    this.#clearAudible();
  }

  #lastSources: readonly Frame[] = [];

  #setAudible(sources: readonly Frame[]) {
    this.#lastSources = sources;
    const calls = sources.flatMap((source) => source.calls);
    const signature = JSON.stringify(calls.map(({ callId, slot, tg_id, tg_text, protocol_label, kind, enc, decrypted }) =>
      [callId, slot, tg_id, tg_text, protocol_label, kind, enc, decrypted]));
    if (signature === this.#signature) return;
    this.#signature = signature;
    this.#sendAudible(calls);
  }

  #clearAudible() {
    if (!this.#lastSources.length) return;
    this.#signature = '';
    this.#lastSources = [];
    this.#sendAudible([]);
  }

  #sendAudible(calls: readonly CallInfo[]) {
    this.#sent = true;
    this.#options.onAudible(this.#line.delayMs, calls);
  }

  #drop() {
    this.#line.clear();
    this.#ready = [];
    this.#sink?.close();
    this.#sink = undefined;
    this.#outAt = undefined;
    this.#lastSources = [];
    this.#winner = undefined;
    this.#signature = '';
    this.#sent = false;
  }
}
