// SPDX-License-Identifier: GPL-3.0-or-later
import { hasPermission, type Role } from '../permissions';
import type { AudibleCall } from '../protocol';
import { clampDelayMs, compileGate, DelayLine, type CallInfo } from './gate';
import { createTrackSink, frameMs, frameSamples, type TrackSink } from './sink';

/** One 20 ms block of mono 48 kHz audio and the calls on the air when it arrived. The samples are shared by all clients and never written. */
export interface Frame { samples: Float32Array; calls: readonly CallInfo[] }
type QueuedFrame = Frame & { at: number };

export interface MixOptions {
  /** Called when the client gains or loses its audio track. */
  onTrack(track: MediaStreamTrack | undefined): void;
  /** Called when the set of audible calls changes, in step with the audio leaving the host. */
  onAudible(delayMs: number, calls: AudibleCall[]): void;
  createSink?: () => TrackSink;
  /** Most frames waiting for their output slot; older ones are dropped. */
  maxReadyFrames?: number;
  /** Silence this long after the last audible frame clears the audible calls. */
  audibleHoldMs?: number;
}

export interface MixStats { written: number; silent: number; gated: number; dropped: number; sinkDropped: number; overflowed: number; skipped: number }

const silence = new Float32Array(frameSamples);

/**
 * One client's audio: the gate for its role, the listener delay, and the track it is written to.
 * Per frame it costs a gate check and a queue push; the samples are not copied until they reach the track.
 */
export class ClientMix {
  #gate = compileGate(undefined);
  #line = new DelayLine<QueuedFrame>(0);
  #ready: QueuedFrame[] = [];
  #sink?: TrackSink;
  #outAt?: number;
  #signature = '';
  #audibleAt = 0;
  #sent = false;
  #written = 0;
  readonly #options: MixOptions;
  readonly stats: MixStats = { written: 0, silent: 0, gated: 0, dropped: 0, sinkDropped: 0, overflowed: 0, skipped: 0 };

  constructor(options: MixOptions) { this.#options = options; }

  get hasTrack() { return this.#sink !== undefined; }
  get delayMs() { return this.#line.delayMs; }
  get queuedMs() { return this.#line.queuedMs + this.#ready.length * frameMs; }

  /** Applies a role at once: revoke queued audio and re-time it before anything else reaches the track. */
  setRole(role: Role | undefined) {
    const previousDelay = this.delayMs;
    this.#gate = compileGate(role);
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
      const denied = (frame: QueuedFrame) => !this.#gate(frame.calls).pass;
      this.stats.gated += this.#line.discard(denied);
      const kept = this.#ready.filter((frame) => !denied(frame));
      this.stats.gated += this.#ready.length - kept.length;
      this.#ready = kept;
      if (this.#sent) {
        if (this.delayMs > previousDelay || !this.#gate(this.#lastCalls).pass) {
          this.#lastCalls = [];
          this.#signature = '';
        }
        this.#sendAudible(this.#lastCalls);
      }
    }
  }

  /** Offers a frame as it arrived. It is kept only if this client's gate lets it through. */
  offer(samples: Float32Array, calls: readonly CallInfo[], at: number) {
    if (!this.#sink) return;
    if (!this.#gate(calls).pass) { this.stats.gated++; return; }
    this.#line.push({ samples, calls, at }, at, frameMs);
  }

  /** Writes the frames that are due at `now`: delayed audio when its time has come, silence otherwise. */
  tick(now: number) {
    const sink = this.#sink;
    if (!sink) return;
    for (const frame of this.#line.release(now)) {
      if (this.#gate(frame.calls).pass) this.#ready.push(frame); else this.stats.gated++;
    }
    const maxReady = this.#options.maxReadyFrames ?? 100;
    while (this.#ready.length > maxReady) { this.#ready.shift(); this.stats.dropped++; }
    let outAt: number = this.#outAt === undefined || now - this.#outAt > 1000 ? now - frameMs : this.#outAt;
    while (outAt + frameMs <= now) {
      const slot: number = outAt + frameMs;
      // Frames already in the ready queue may have been released under a shorter delay.
      const next = this.#ready[0];
      const frame = next && slot >= next.at + this.delayMs ? this.#ready.shift() : undefined;
      if (!sink.write(frame?.samples ?? silence, slot)) this.stats.sinkDropped++;
      this.#written++;
      this.stats.written = this.#written;
      if (frame) this.#markAudible(frame.calls, slot); else { this.stats.silent++; this.#markSilent(slot); }
      outAt = slot;
    }
    this.#outAt = outAt;
    this.stats.overflowed = this.#line.overflowed;
    this.stats.skipped = this.#line.skipped;
  }

  close() { this.#drop(); }

  /** Forgets everything queued and tells the client nothing is audible now. The track stays. */
  reset() {
    this.#line.clear();
    this.#ready = [];
    this.#outAt = undefined;
    this.#signature = '';
    this.#lastCalls = [];
    if (this.#sink && this.#sent) this.#sendAudible([]);
  }

  #lastCalls: readonly CallInfo[] = [];

  #markAudible(calls: readonly CallInfo[], at: number) {
    const signature = calls.map((call) => `${call.slot}:${call.tg_id}`).join(',');
    this.#audibleAt = at;
    if (signature === this.#signature && this.#sent) return;
    this.#signature = signature;
    this.#lastCalls = calls;
    this.#sendAudible(calls);
  }

  #markSilent(at: number) {
    if (!this.#signature || at - this.#audibleAt <= (this.#options.audibleHoldMs ?? 500)) return;
    this.#signature = '';
    this.#lastCalls = [];
    this.#sendAudible([]);
  }

  #sendAudible(calls: readonly CallInfo[]) {
    this.#sent = true;
    this.#options.onAudible(this.#line.delayMs, calls.slice(0, 8).map(({ slot, tg_id, tg_text, protocol_label }) => ({
      slot, tg_id, ...(tg_text === undefined ? {} : { tg_text }), ...(protocol_label === undefined ? {} : { protocol_label }),
    })));
  }

  #drop() {
    this.#line.clear();
    this.#ready = [];
    this.#sink?.close();
    this.#sink = undefined;
    this.#outAt = undefined;
    this.#signature = '';
    this.#sent = false;
  }
}
