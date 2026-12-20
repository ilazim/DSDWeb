// SPDX-License-Identifier: GPL-3.0-or-later
import { fitsSpan, type TaggedPcmBlock } from '@dsdweb/shared';
import { defaultPolicy, isBlockedMode, resolveEntry, type Policy } from './policy';
import type { AudibleCall, BlockReason, CallEndReason, CallView, LaneSpan, LaneView, PlaybackMode, SchedulerEvent,
  SchedulerListener, TypedGrant, VoiceCallEvent } from './types';

/** A grant this old when it reaches the scheduler is stale and is dropped. */
export const staleGrantMs = 3_000;
/** A lane that has not produced voice this long after assignment is recycled. */
export const acquireTimeoutMs = 1_000;
/** A call with no voice this long is over. */
export const inactivityTimeoutMs = 1_000;
/** An idle lane is released after this long, except for the warm spare. */
export const idleLaneMs = 60_000;

export interface SchedulerOptions {
  /** The tuner's physical centre and sample rate, the values `fitsSpan` is defined against. */
  span: LaneSpan;
  /** The site the control channel is locked to; grants from another site are dropped. */
  site?: string | null;
  policy?: Partial<Policy>;
  /** Injected clock; tests pass a fake one. */
  now?: () => number;
  idleTeardownMs?: number;
  /** Acquisition can wait longer while a decoder is starting. Voice has its own timeout once the lane is ready. */
  laneStartupMs?: number;
  /** Idle lanes always kept warm for the next grant. */
  spareLanes?: number;
}

interface Call {
  token: string;
  slotKey: string;
  grant: TypedGrant;
  lane: string;
  generation: number;
  state: 'assigned' | 'active';
  muted: boolean;
  record?: boolean;
  stream?: boolean;
  /** What the voice decoder reported for the call's frames: a key is applied, and its ALG ID and key id (identifiers only). */
  decryptable: boolean;
  algid: number | null;
  kid: number | null;
  priority: number;
  assignedAtMs: number;
  startedAtMs: number | null;
  lastGrantAtMs: number;
  lastVoiceAtMs: number;
  decoderCallId: string | null;
  endedAtMs: number | null;
}

interface Lane {
  id: string;
  carrierHz: number | null;
  generation: number;
  state: 'idle' | 'assigned' | 'active' | 'hangtime';
  ready: boolean;
  calls: Set<string>;
  idleSinceMs: number | null;
  hangtimeUntilMs: number | null;
  lastActiveMs: number;
  voice: Map<VoiceCallEvent['slot'], VoiceCallEvent>;
  retired: Map<VoiceCallEvent['slot'], string>;
}

type Verdict = { ok: true; priority: number; muted: boolean; record?: boolean; stream?: boolean } | { ok: false; reason: BlockReason };

const slotKey = (site: string, freqHz: number, slot: 0 | 1 | null) => `${site}|${freqHz}|${slot ?? 'fdma'}`;
/** A repeat or update names the same call; a different talker on the same slot supersedes it. */
const sameCall = (a: TypedGrant, b: TypedGrant) =>
  a.protocol === b.protocol && a.kind === b.kind && a.tg === b.tg && (a.src === b.src || a.src === null || b.src === null);
const laneNumber = (lane: string) => Number(lane.slice(lane.lastIndexOf('-') + 1)) || 0;

/**
 * Picks the calls local playback hears. Priority keeps the highest list priority and holds the current winner on a
 * tie; mix plays every eligible call. Muted calls are never audible.
 */
export function pickAudible(calls: readonly AudibleCall[], mode: PlaybackMode, current: string | null = null): string[] {
  const eligible = calls.filter((call) => !call.muted);
  if (mode === 'mix') return eligible.map((call) => call.callId);
  let best: AudibleCall | undefined;
  for (const call of eligible) {
    if (!best || call.priority > best.priority) {
      best = call;
      continue;
    }
    if (call.priority < best.priority) continue;
    if (call.callId === current) best = call;
    else if (best.callId === current) continue;
    else {
      const started = call.startedAtMs ?? Number.POSITIVE_INFINITY;
      const held = best.startedAtMs ?? Number.POSITIVE_INFINITY;
      if (started < held || (started === held && call.callId < best.callId)) best = call;
    }
  }
  return best ? [best.callId] : [];
}

/**
 * Grant admission, lane allocation and call lifecycle for span-mode trunk following. Pure and clock-injected: it
 * decides lanes and playback, and never touches a decoder, the DOM or the engine.
 */
export class Scheduler {
  private readonly listeners = new Set<SchedulerListener>();
  private readonly lanesById = new Map<string, Lane>();
  private readonly callsByToken = new Map<string, Call>();
  /** One call per site, carrier and slot; a second TDMA slot is a separate key on the same lane. */
  private readonly slots = new Map<string, string>();
  private readonly clock: () => number;
  private readonly idleTeardownMs: number;
  private readonly laneStartupMs: number;
  private readonly spareLanes: number;
  private laneSeq = 0;
  private callSeq = 0;
  private priorityWinner: string | null = null;
  private span: LaneSpan;
  private site: string | null;
  private policy: Policy;

  constructor(options: SchedulerOptions) {
    this.span = options.span;
    this.site = options.site ?? null;
    this.policy = { ...defaultPolicy, ...options.policy };
    this.clock = options.now ?? (() => Date.now());
    this.idleTeardownMs = options.idleTeardownMs ?? idleLaneMs;
    this.laneStartupMs = options.laneStartupMs ?? acquireTimeoutMs;
    this.spareLanes = Math.max(0, options.spareLanes ?? 1);
  }

  subscribe(listener: SchedulerListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  get currentSpan(): LaneSpan { return this.span; }
  get currentPolicy(): Policy { return this.policy; }

  setSpan(span: LaneSpan) {
    this.span = span;
    for (const call of [...this.callsByToken.values()]) {
      if (!fitsSpan(call.grant.freqHz, span.centerHz, span.rateHz)) this.endCall(call, 'outOfSpan', this.clock());
    }
  }

  /** A new control-channel site retires the calls of the old one; grants are only admitted from the current site. */
  setSite(site: string | null) {
    if (this.site === site) return;
    this.site = site;
    const now = this.clock();
    for (const call of [...this.callsByToken.values()]) this.endCall(call, 'site', now);
  }

  /** A capture discontinuity ends all calls, even when the new capture covers the same frequencies. */
  reset() {
    for (const lane of [...this.lanesById.values()]) this.release(lane, 'reset');
    this.priorityWinner = null;
    this.emitLanes();
  }

  stop() {
    for (const lane of [...this.lanesById.values()]) this.release(lane);
    this.priorityWinner = null;
    this.emitLanes();
  }

  /** Policy edits (hold, lockout, list revision) take effect on active calls immediately. */
  setPolicy(change: Partial<Policy>) {
    this.policy = {
      ...this.policy,
      ...change,
      lockout: change.lockout ?? this.policy.lockout,
      hangtimeMs: Math.max(0, change.hangtimeMs ?? this.policy.hangtimeMs),
    };
    const now = this.clock();
    for (const call of [...this.callsByToken.values()]) this.recheck(call, now);
    this.emitLanes();
  }

  /** Explicitly end the current identity on one slot, leaving another slot on the carrier untouched. */
  skip(callId: string) {
    const call = this.callsByToken.get(callId);
    if (!call) return false;
    this.endCall(call, 'policy', this.clock());
    return true;
  }

  grant(grant: TypedGrant) {
    const now = this.clock();
    if (this.site !== null && grant.site !== this.site) return;
    if (now - grant.atMs > staleGrantMs) return;
    if (!Number.isFinite(grant.freqHz) || grant.freqHz <= 0) return;

    const key = slotKey(grant.site, grant.freqHz, grant.slot);
    const occupying = this.slots.get(key);
    if (occupying) {
      const old = this.callsByToken.get(occupying);
      if (old && !sameCall(old.grant, grant)) this.endCall(old, 'superseded', now);
    }
    const merged = this.slots.get(key);
    if (merged) {
      const call = this.callsByToken.get(merged);
      if (call) {
        // Once the voice decoder has classified the call, a control-channel repeat is not evidence
        // that this slot's PCM has changed protection.
        const enc = call.state === 'active' ? call.grant.enc : grant.enc ?? call.grant.enc;
        call.grant = { ...grant, src: grant.src ?? call.grant.src, enc };
        call.lastGrantAtMs = now;
        // A repeat only refreshes pending intent; it must not restart an active call.
        if (call.state === 'assigned') call.assignedAtMs = now;
        this.recheck(call, now);
        this.emitLanes();
        return;
      }
    }

    const verdict = this.verdict(grant);
    if (!verdict.ok) {
      this.emit({ type: 'blocked', grant, reason: verdict.reason });
      this.emitLanes();
      return;
    }
    if (!fitsSpan(grant.freqHz, this.span.centerHz, this.span.rateHz)) {
      this.emit({ type: 'outOfSpan', grant });
      this.emitLanes();
      return;
    }

    const lane = this.place(grant);
    // A fresh carrier or an empty lane starts a new generation, so the worker resets; a second TDMA slot on a
    // running lane keeps the generation and only attaches the slot.
    if (!lane.calls.size || lane.carrierHz !== grant.freqHz) {
      lane.generation += 1;
      lane.ready = false;
      lane.voice.clear();
      lane.retired.clear();
    }
    lane.carrierHz = grant.freqHz;
    lane.idleSinceMs = null;
    lane.hangtimeUntilMs = null;
    lane.lastActiveMs = now;
    lane.state = 'assigned';

    const call: Call = {
      token: `call-${++this.callSeq}`,
      slotKey: key,
      grant,
      lane: lane.id,
      generation: lane.generation,
      state: 'assigned',
      muted: verdict.muted,
      record: verdict.record,
      stream: verdict.stream,
      priority: verdict.priority,
      assignedAtMs: now,
      startedAtMs: null,
      lastGrantAtMs: now,
      lastVoiceAtMs: now,
      decryptable: false,
      algid: null,
      kid: null,
      decoderCallId: null,
      endedAtMs: null,
    };
    this.callsByToken.set(call.token, call);
    this.slots.set(key, call.token);
    lane.calls.add(call.token);
    this.emit({ type: 'assign', lane: lane.id, site: grant.site, freqHz: grant.freqHz, protocol: grant.protocol,
      generation: lane.generation, slotHint: grant.slot });
    this.emitLanes();
  }

  voiceEvent(event: VoiceCallEvent) {
    const lane = this.lanesById.get(event.lane);
    if (!lane || lane.generation !== event.generation) return;
    const call = this.callFor(lane, event.slot);
    const now = this.clock();

    if (event.state === 'end') {
      if (lane.voice.get(event.slot)?.callId === event.callId) lane.voice.delete(event.slot);
      if (call?.decoderCallId === event.callId) this.endCall(call, event.reason ?? 'terminator', now);
      return;
    }
    if (lane.retired.get(event.slot) === event.callId) return;
    if (call?.decoderCallId && call.decoderCallId !== event.callId) return;
    lane.voice.set(event.slot, event);
    if (!call) return;
    if (call.state === 'assigned' && ((event.tg !== null && event.tg !== call.grant.tg)
      || (event.src !== null && call.grant.src !== null && event.src !== call.grant.src))) return;
    if (event.tg !== null) call.grant = { ...call.grant, tg: event.tg, src: event.src ?? call.grant.src };
    else if (event.src !== null) call.grant = { ...call.grant, src: event.src };
    if (event.enc !== null) call.grant = { ...call.grant, enc: event.enc };
    call.decryptable = event.enc === true && event.decryptable;
    call.algid = event.algid;
    call.kid = event.kid;

    call.lastVoiceAtMs = now;
    // A late entry can reach a pending slot before its start; that voice opens the call.
    if (call.state === 'assigned') {
      call.state = 'active';
      call.startedAtMs = now;
      call.decoderCallId = event.callId;
      lane.state = 'active';
      if (this.recheck(call, now)) this.emit({ type: 'callStart', call: this.view(call) });
    } else {
      this.recheck(call, now);
    }
    this.emitLanes();
  }

  /** Match PCM by lane, generation, slot and decoder call ID, and refresh the call's voice clock. */
  voicePcm({ lane: id, generation, slot, callId }: TaggedPcmBlock): CallView | undefined {
    const lane = this.lanesById.get(id);
    if (!lane || lane.generation !== generation) return;
    const event = lane.voice.get(slot);
    if (!event || event.callId !== callId || lane.retired.get(slot) === callId) return;
    const pending = this.callFor(lane, slot);
    if (pending?.state === 'assigned') this.voiceEvent(event);
    const call = this.callFor(lane, slot);
    if (!call || call.decoderCallId !== callId) return;
    call.lastVoiceAtMs = this.clock();
    return this.view(call);
  }

  /** The engine reset the lane for this generation; an old generation's acknowledgement is ignored. */
  laneReady(lane: string, generation: number) {
    const found = this.lanesById.get(lane);
    if (!found || found.generation !== generation || found.ready) return;
    found.ready = true;
    const now = this.clock();
    for (const token of found.calls) {
      const call = this.callsByToken.get(token);
      if (call?.state === 'assigned') call.assignedAtMs = now;
    }
    this.emitLanes();
  }

  laneFailed(lane: string, generation: number) {
    const found = this.lanesById.get(lane);
    if (!found || found.generation !== generation) return;
    this.release(found, 'reset');
    this.emitLanes();
  }

  /** Expires acquisition and inactivity timers, ends hangtime, and releases ripe idle lanes but for the spare. */
  tick(nowMs: number = this.clock()) {
    let changed = false;
    for (const call of [...this.callsByToken.values()]) {
      const limit = call.state === 'active' ? inactivityTimeoutMs
        : this.lanesById.get(call.lane)?.ready ? acquireTimeoutMs : this.laneStartupMs;
      const since = call.state === 'active' ? call.lastVoiceAtMs : call.assignedAtMs;
      if (nowMs - since < limit) continue;
      this.endCall(call, 'timeout', nowMs);
      changed = true;
    }
    for (const lane of this.lanesById.values()) {
      if (lane.calls.size || lane.state !== 'hangtime') continue;
      if ((lane.hangtimeUntilMs ?? 0) > nowMs) continue;
      lane.state = 'idle';
      lane.carrierHz = null;
      lane.hangtimeUntilMs = null;
      lane.idleSinceMs = nowMs;
      changed = true;
    }
    const idle = [...this.lanesById.values()]
      .filter((lane) => !lane.calls.size && lane.state === 'idle')
      .sort((a, b) => (b.idleSinceMs ?? 0) - (a.idleSinceMs ?? 0));
    for (const lane of idle.slice(this.spareLanes)) {
      if (nowMs - (lane.idleSinceMs ?? nowMs) < this.idleTeardownMs) continue;
      this.release(lane);
      changed = true;
    }
    if (changed) this.emitLanes();
  }

  lanes(): LaneView[] {
    return [...this.lanesById.values()].sort((a, b) => laneNumber(a.id) - laneNumber(b.id)).map((lane) => ({
      id: lane.id,
      carrierHz: lane.carrierHz,
      generation: lane.generation,
      state: lane.calls.size ? (this.activeOn(lane) ? 'active' : 'assigned') : lane.state,
      ready: lane.ready,
      calls: [...lane.calls]
        .map((token) => this.callsByToken.get(token))
        .filter((call): call is Call => call !== undefined)
        .map((call) => this.view(call)),
    }));
  }

  /** Every admitted call, including pending ones. */
  calls(): CallView[] {
    return [...this.callsByToken.values()].map((call) => this.view(call));
  }

  /** Calls whose voice decoder has started; what playback chooses from. */
  activeCalls(): CallView[] {
    return [...this.callsByToken.values()].filter((call) => call.state === 'active').map((call) => this.view(call));
  }

  /** The scheduler remembers the priority winner so an equal-priority newcomer does not steal playback. */
  pickAudible(calls: readonly AudibleCall[] = this.activeCalls(), mode: PlaybackMode = 'priority'): string[] {
    const picked = pickAudible(calls, mode, this.priorityWinner);
    this.priorityWinner = mode === 'priority' ? picked[0] ?? null : null;
    return picked;
  }

  private verdict(grant: TypedGrant): Verdict {
    if (grant.kind === 'data') return { ok: false, reason: 'data' };
    const entry = resolveEntry(this.policy.list, grant.tg);
    if (this.policy.lockout.includes(grant.tg) || isBlockedMode(entry?.mode)) return { ok: false, reason: 'lockout' };
    if (this.policy.hold !== null) {
      if (grant.tg !== this.policy.hold) return { ok: false, reason: 'hold' };
    } else if (this.policy.followListed && !entry) {
      return { ok: false, reason: 'unlisted' };
    }
    if (this.policy.skipEncrypted && grant.enc === true) return { ok: false, reason: 'encrypted' };
    return { ok: true, priority: entry?.priority ?? 0, muted: entry?.audio === false || this.mutedFor(grant.enc),
      record: entry?.record, stream: entry?.stream };
  }

  private mutedFor(enc: boolean | null) {
    // Unknown encryption under skip-encrypted is a bounded, muted acquisition until the decoder classifies it.
    return (this.policy.muteEncrypted && enc === true) || (this.policy.skipEncrypted && enc === null);
  }

  /** Re-applies policy to a call after a grant, voice event or policy edit; true when the call survives. */
  private recheck(call: Call, now: number) {
    const verdict = this.verdict(call.grant);
    if (verdict.ok) {
      call.priority = verdict.priority;
      call.muted = verdict.muted;
      call.record = verdict.record;
      call.stream = verdict.stream;
      return true;
    }
    if (call.state === 'assigned') {
      this.dropPending(call, now);
      this.emit({ type: 'blocked', grant: call.grant, reason: verdict.reason });
    } else {
      this.endCall(call, verdict.reason === 'encrypted' ? 'encrypted' : 'policy', now);
    }
    return false;
  }

  /** A pending call that policy stops keeping is removed without a callEnd: it never started. */
  private dropPending(call: Call, now: number) {
    this.callsByToken.delete(call.token);
    if (this.slots.get(call.slotKey) === call.token) this.slots.delete(call.slotKey);
    const lane = this.lanesById.get(call.lane);
    if (lane) {
      lane.calls.delete(call.token);
      this.refresh(lane, now);
    }
  }

  private place(grant: TypedGrant): Lane {
    const lanes = [...this.lanesById.values()];
    const sameCarrier = lanes.filter((lane) => lane.carrierHz === grant.freqHz && this.canPlace(lane, grant));
    const busy = sameCarrier.find((lane) => lane.calls.size > 0);
    if (busy) return busy;
    const hanging = sameCarrier.find((lane) => lane.calls.size === 0);
    if (hanging) return hanging;
    const idle = lanes.filter((lane) => !lane.calls.size && lane.state === 'idle')
      .sort((a, b) => (b.idleSinceMs ?? 0) - (a.idleSinceMs ?? 0))[0];
    if (idle) return idle;
    const spare = lanes.filter((lane) => !lane.calls.size && lane.state === 'hangtime')
      .sort((a, b) => b.lastActiveMs - a.lastActiveMs)[0];
    if (spare) return spare;
    const lane: Lane = {
      id: `lane-${++this.laneSeq}`,
      carrierHz: null,
      generation: 0,
      state: 'idle',
      ready: false,
      calls: new Set(),
      idleSinceMs: null,
      hangtimeUntilMs: null,
      lastActiveMs: 0,
      voice: new Map(),
      retired: new Map(),
    };
    this.lanesById.set(lane.id, lane);
    return lane;
  }

  /** Both TDMA slots share a lane; an FDMA call needs the lane to itself. */
  private canPlace(lane: Lane, grant: TypedGrant) {
    if (!lane.calls.size) return true;
    if (grant.slot === null) return false;
    for (const token of lane.calls) {
      const call = this.callsByToken.get(token);
      if (!call || call.grant.protocol !== grant.protocol || call.grant.site !== grant.site
        || call.grant.slot === null || call.grant.slot === grant.slot) return false;
    }
    return true;
  }

  private callFor(lane: Lane, slot: 0 | 1 | null) {
    for (const token of lane.calls) {
      const call = this.callsByToken.get(token);
      if (call?.grant.slot === slot) return call;
    }
  }

  private activeOn(lane: Lane) {
    for (const token of lane.calls) if (this.callsByToken.get(token)?.state === 'active') return true;
    return false;
  }

  private endCall(call: Call, reason: CallEndReason, now: number) {
    if (call.endedAtMs !== null) return;
    call.endedAtMs = now;
    this.callsByToken.delete(call.token);
    if (this.slots.get(call.slotKey) === call.token) this.slots.delete(call.slotKey);
    const lane = this.lanesById.get(call.lane);
    if (lane) {
      if (call.decoderCallId) lane.retired.set(call.grant.slot, call.decoderCallId);
      lane.calls.delete(call.token);
      this.refresh(lane, now);
    }
    this.emit({ type: 'callEnd', call: this.view(call), reason });
    this.emitLanes();
  }

  /** After a call ends: hangtime keeps the carrier, then the lane is idle and free for another carrier. */
  private refresh(lane: Lane, now: number) {
    lane.hangtimeUntilMs = null;
    lane.idleSinceMs = null;
    if (lane.calls.size) {
      lane.state = this.activeOn(lane) ? 'active' : 'assigned';
      return;
    }
    lane.lastActiveMs = now;
    if (this.policy.hangtimeMs > 0) {
      lane.state = 'hangtime';
      lane.hangtimeUntilMs = now + this.policy.hangtimeMs;
    } else {
      lane.state = 'idle';
      lane.carrierHz = null;
      lane.idleSinceMs = now;
    }
  }

  private release(lane: Lane, reason: 'stopped' | 'reset' = 'stopped') {
    for (const token of [...lane.calls]) {
      const call = this.callsByToken.get(token);
      if (call) this.endCall(call, reason, this.clock());
    }
    lane.calls.clear();
    this.lanesById.delete(lane.id);
    this.emit({ type: 'release', lane: lane.id, generation: lane.generation });
  }

  private view(call: Call): CallView {
    return {
      callId: call.token,
      decoderCallId: call.decoderCallId,
      site: call.grant.site,
      freqHz: call.grant.freqHz,
      slot: call.grant.slot,
      protocol: call.grant.protocol,
      kind: call.grant.kind,
      tg: call.grant.tg,
      src: call.grant.src,
      enc: call.grant.enc,
      emergency: call.grant.emergency,
      lane: call.lane,
      generation: call.generation,
      state: call.endedAtMs === null ? call.state : 'ended',
      muted: call.muted,
      record: call.record,
      stream: call.stream,
      decryptable: call.decryptable,
      algid: call.algid,
      kid: call.kid,
      priority: call.priority,
      startedAtMs: call.startedAtMs,
      assignedAtMs: call.assignedAtMs,
      lastGrantAtMs: call.lastGrantAtMs,
    };
  }

  private emitLanes() {
    this.emit({ type: 'lanes', lanes: this.lanes() });
  }

  private emit(event: SchedulerEvent) {
    for (const listener of this.listeners) listener(event);
  }
}
