// SPDX-License-Identifier: GPL-3.0-or-later
import type { TaggedPcmBlock } from '@dsdweb/shared';
import type { BandwidthMode, ReceivePreferences } from '../protocol';
import { defaultReceiverId, type Role } from '../permissions';
import { CallTracker, type CallInfo } from './gate';
import { ClientMix, type Frame, type MixStats } from './mix';
import { Resampler } from './resample';
import { frameMs, frameSamples, type TrackSink } from './sink';
import { negotiator, opusBitrate, type Negotiator } from './rtc';

/** The part of `HostConnection` the audio code uses. */
export interface AudioClient {
  readonly ready: boolean;
  readonly role: Role | undefined;
  readonly mode?: BandwidthMode;
  readonly receivePreferences?: ReceivePreferences;
  readonly peer: RTCPeerConnection | undefined;
  enforceAccessDeadline?(): boolean;
  onReady(listener: () => void): void;
  onClose(listener: () => void): void;
  onRoleChange(listener: (role: Role) => void): void;
  onModeChange?(listener: (mode: BandwidthMode) => void): void;
  onReceivePreferences?(listener: (preferences: ReceivePreferences) => void): void;
  onRtc(listener: (message: { kind: 'answer'; sdp: string }) => void): void;
  sendRtc(sdp: string): boolean;
  publishAudible(delayMs: number, calls: readonly CallInfo[]): boolean;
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
interface Pipe { tracker: CallTracker; resampler: Resampler; carry: Float32Array; signature?: string }

export interface TaggedAudioSource extends Pick<TaggedPcmBlock, 'callId' | 'generation' | 'lane' | 'slot'> {
  tg: number | null;
  src: number | null;
  enc: boolean | null;
  kind: NonNullable<CallInfo['kind']>;
  /** Host stream policy has approved this PCM. */
  streamAllowed: boolean;
  /**
   * For an encrypted call: the decoder applied a key to its frames (its own verdict, after the keyring chose the key for the
   * call's key id or talkgroup). Without it the PCM is the decoder's noise or silence and is never forwarded. It says a key is
   * applied, not that the audio is intelligible: a wrong key decrypts to noise and still counts.
   */
  decryptable?: boolean;
  priority?: number;
  tgText?: string;
  protocolLabel?: string;
}

interface TaggedSource { tag: TaggedAudioSource; resampler: Resampler; nextPos?: number }
interface CapturedFrame { frame: Frame; listeners: Set<Entry> }
interface TaggedPipe {
  sources: Map<string, TaggedSource>;
  frames: Map<number, Map<string, CapturedFrame>>;
  origin?: { samplePos: number; at: number };
  releasedAt: number;
  lastCaptureAt?: number;
}

const taggedSamples = 160;
const alignmentMs = 60;
const maxAlignmentLeadMs = 1000;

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
  readonly #tagged = new Map<string, TaggedPipe>();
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

  /** Input callbacks and tagged source lifecycle for a receiver's engine. */
  forReceiver(receiver: string) {
    return {
      onPcm: (bytes: Uint8Array, format: PcmFormat) => this.pushPcm(bytes, format, receiver),
      onCall: (frame: unknown) => this.pushCall(frame, receiver),
      setTaggedSource: (source: TaggedAudioSource) => this.setTaggedSource(source, receiver),
      onTaggedPcm: (block: TaggedPcmBlock) => this.pushTaggedPcm(block, receiver),
      endTaggedSource: (callId: string) => this.endTaggedSource(callId, receiver),
      revokeTaggedSource: (callId: string) => this.revokeTaggedSource(callId, receiver),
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

  /** Forget input framing at a decoder reset, including queued audio from the previous generation. */
  resetInput(receiver: string) {
    this.#pipes.delete(receiver);
    this.#tagged.delete(receiver);
    for (const entry of this.#entries) if (entry.receiver === receiver) entry.mix.reset();
  }

  /** Register/update the verified identity and host policy before feeding a call's PCM. */
  setTaggedSource(tag: TaggedAudioSource, receiver = defaultReceiverId) {
    let pipe = this.#tagged.get(receiver);
    if (!pipe) {
      pipe = { sources: new Map(), frames: new Map(), releasedAt: -Infinity };
      this.#tagged.set(receiver, pipe);
    }
    const current = pipe.sources.get(tag.callId);
    if (current) {
      const old = current.tag;
      if (tag.lane === old.lane && tag.generation < old.generation) return;
      if (old.generation === tag.generation && old.lane === tag.lane && old.slot === tag.slot && old.tg === tag.tg
        && old.src === tag.src && old.kind === tag.kind && old.enc === tag.enc && old.streamAllowed === tag.streamAllowed
        && old.decryptable === tag.decryptable) {
        current.tag = { ...tag };
        return;
      }
      this.revokeTaggedSource(tag.callId, receiver);
    }
    pipe.sources.set(tag.callId, { tag: { ...tag }, resampler: new Resampler() });
  }

  /** End a call without discarding its already-captured, permitted trailing audio. */
  endTaggedSource(callId: string, receiver = defaultReceiverId) {
    this.#tagged.get(receiver)?.sources.delete(callId);
  }

  /** Invalidate the source and remove its audio from alignment, delay, and ready queues. */
  revokeTaggedSource(callId: string, receiver = defaultReceiverId) {
    this.endTaggedSource(callId, receiver);
    for (const frames of this.#tagged.get(receiver)?.frames.values() ?? []) frames.delete(callId);
    for (const entry of this.#entries) if (entry.receiver === receiver) entry.mix.revokeSource(callId);
  }

  /** Offer one 20 ms block. Use a common 8 kHz sample clock for simultaneous sources. */
  pushTaggedPcm(block: TaggedPcmBlock, receiver = defaultReceiverId) {
    const pipe = this.#tagged.get(receiver);
    const source = pipe?.sources.get(block.callId);
    if (!pipe || !source || block.samples.length !== taggedSamples || !Number.isSafeInteger(block.samplePos) || block.samplePos < 0) return;
    const tag = source.tag;
    if (!tag.streamAllowed || tag.tg === null || tag.enc === null || tag.lane !== block.lane
      || tag.generation !== block.generation || tag.slot !== block.slot) return;
    // An encrypted call with no key applied is noise or silence: it reaches no client, whatever the role.
    if (tag.enc && tag.decryptable !== true) return;
    const call: CallInfo = { callId: tag.callId, slot: tag.slot ?? 0, tg_id: tag.tg, kind: tag.kind, enc: tag.enc,
      tg_text: tag.tgText?.slice(0, 64), protocol_label: tag.protocolLabel?.slice(0, 32), ...(tag.enc && { decrypted: true }) };
    const listeners = new Set([...this.#entries].filter((entry) => entry.receiver === receiver && entry.mix.accepts([call])));
    if (!listeners.size) {
      source.resampler.reset();
      source.nextPos = undefined;
      return;
    }
    if (source.nextPos !== undefined && block.samplePos < source.nextPos) return;
    const now = this.#now();
    pipe.origin ??= { samplePos: block.samplePos, at: now };
    let at = pipe.origin.at + Math.round((block.samplePos - pipe.origin.samplePos) / taggedSamples) * frameMs;
    // Re-anchor after an idle capture gap that outran the alignment window.
    if (!pipe.frames.size && pipe.lastCaptureAt !== undefined && now - pipe.lastCaptureAt > maxAlignmentLeadMs) {
      pipe.origin = { samplePos: block.samplePos, at: now };
      at = now;
    }
    if (at <= pipe.releasedAt || at < now - maxAlignmentLeadMs || at > now + maxAlignmentLeadMs) return;
    pipe.lastCaptureAt = now;
    if (source.nextPos !== block.samplePos) source.resampler.reset();
    source.nextPos = block.samplePos + taggedSamples;
    const frames = pipe.frames.get(at) ?? new Map<string, CapturedFrame>();
    frames.set(block.callId, { listeners, frame: { samples: source.resampler.processMono(block.samples), calls: [call], priority: tag.priority } });
    pipe.frames.set(at, frames);
  }

  #pipe(receiver: string): Pipe {
    let pipe = this.#pipes.get(receiver);
    if (!pipe) {
      pipe = { tracker: new CallTracker(), resampler: new Resampler(), carry: new Float32Array(0) };
      this.#pipes.set(receiver, pipe);
    }
    return pipe;
  }

  pushCall(frame: unknown, receiver = defaultReceiverId) {
    const revoked = this.#pipe(receiver).tracker.update(frame, this.#now());
    for (const callId of revoked) for (const entry of this.#entries) if (entry.receiver === receiver) entry.mix.revokeSource(callId);
  }

  pushPcm(bytes: Uint8Array, format: PcmFormat, receiver = defaultReceiverId) {
    if (format.sampleRate !== 8000) return;
    const listeners = [...this.#entries].filter((entry) => entry.receiver === receiver);
    if (!listeners.length) return;
    const now = this.#now();
    const pipe = this.#pipe(receiver);
    // The legacy stream does not attest to successful decryption for this block.
    const calls = pipe.tracker.current(now).map((call) => call.enc ? { ...call, enc: null } : call);
    const signature = JSON.stringify(calls.map(({ callId, slot, tg_id, enc, kind }) => [callId, slot, tg_id, enc, kind]));
    if (pipe.signature !== signature) {
      pipe.signature = signature;
      pipe.resampler.reset();
      pipe.carry = new Float32Array(0);
    }
    if (!listeners.some(({ mix }) => mix.accepts(calls))) {
      // Keep the framing/drop counters but never carry a denied block into a newly allowed call.
      pipe.resampler.reset();
      pipe.carry = new Float32Array(0);
      for (const { mix } of listeners) if (mix.hasTrack) mix.stats.gated++;
      this.tick();
      return;
    }
    const fresh = pipe.resampler.process(bytes, format.channels);
    const all = new Float32Array(pipe.carry.length + fresh.length);
    all.set(pipe.carry);
    all.set(fresh, pipe.carry.length);
    let offset = 0;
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
    for (const [receiver, pipe] of this.#tagged) {
      const due = [...pipe.frames.keys()].filter((at) => at + alignmentMs <= now).sort((a, b) => a - b);
      for (const at of due) {
        const sources = [...pipe.frames.get(at)!.values()];
        pipe.frames.delete(at);
        pipe.releasedAt = at;
        for (const entry of this.#entries) {
          if (entry.receiver !== receiver) continue;
          const permitted = sources.filter(({ frame, listeners }) => listeners.has(entry) && entry.mix.accepts(frame.calls)).map(({ frame }) => frame);
          if (permitted.length) entry.mix.offerSources(permitted, at + alignmentMs);
        }
      }
      if (!pipe.frames.size && !pipe.sources.size) {
        pipe.origin = undefined;
        pipe.releasedAt = -Infinity;
        pipe.lastCaptureAt = undefined;
      }
    }
    for (const { client, mix } of this.#entries) if (client.enforceAccessDeadline?.() !== false) mix.tick(now);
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
      } else {
        void entry.negotiate?.setBitrate(client.mode === 'low' ? 16_000 : client.mode === 'audio' ? 24_000 : opusBitrate);
        entry.mix.setRole(client.role);
      }
      this.#pruneCaptured(entry);
      this.#resetLegacyCarry(entry.receiver);
    };
    const start = () => {
      if (client.receivePreferences) entry.mix.setPreferences(client.receivePreferences);
      update();
      if (entry.mix.hasTrack && entry.mix.delayMs > 0) client.publishAudible(entry.mix.delayMs, []);
    };
    if (client.ready) start(); else client.onReady(start);
    client.onRoleChange(() => { update(); entry.mix.refreshAudible(); });
    client.onModeChange?.(update);
    client.onReceivePreferences?.((preferences) => {
      entry.mix.setPreferences(preferences);
      this.#pruneCaptured(entry);
      this.#resetLegacyCarry(entry.receiver);
    });
    const detach = () => {
      if (!this.#entries.delete(entry)) return;
      entry.mix.close();
      this.#pruneCaptured(entry);
      entry.negotiate?.close();
      if (!this.#entries.size) this.#stop();
    };
    client.onClose(detach);
    return detach;
  }

  #resetLegacyCarry(receiver: string) {
    const pipe = this.#pipes.get(receiver);
    if (!pipe) return;
    pipe.resampler.reset();
    pipe.carry = new Float32Array(0);
  }

  #pruneCaptured(entry: Entry, all = false) {
    for (const frames of this.#tagged.get(entry.receiver)?.frames.values() ?? []) {
      for (const [id, { frame, listeners }] of frames) {
        if (all || !entry.mix.accepts(frame.calls)) listeners.delete(entry);
        if (!listeners.size) frames.delete(id);
      }
    }
  }

  /**
   * Moves a client to another receiver. Audio still queued from the old one is discarded (it would otherwise play after the
   * switch), the audible label is cleared, and the same track carries the new receiver's audio.
   */
  setReceiver(client: AudioClient, receiver: string) {
    for (const entry of this.#entries) {
      if (entry.client !== client || entry.receiver === receiver) continue;
      this.#pruneCaptured(entry, true);
      entry.receiver = receiver;
      entry.mix.reset();
      if (client.receivePreferences) entry.mix.setPreferences(client.receivePreferences);
    }
  }

  close() {
    for (const entry of [...this.#entries]) { entry.mix.close(); entry.negotiate?.close(); }
    this.#entries.clear();
    this.#stop();
    this.#pipes.clear();
    this.#tagged.clear();
  }

  #start() {
    if (this.#timer || this.#options.manualTick) return;
    this.#timer = setInterval(() => this.tick(), frameMs);
  }

  #stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const pipe of this.#pipes.values()) { pipe.resampler.reset(); pipe.carry = new Float32Array(0); pipe.tracker.clear(); }
    for (const pipe of this.#tagged.values()) {
      pipe.frames.clear();
      pipe.origin = undefined;
      pipe.releasedAt = -Infinity;
      pipe.lastCaptureAt = undefined;
      for (const source of pipe.sources.values()) { source.resampler.reset(); source.nextPos = undefined; }
    }
  }
}

export type { Frame };
