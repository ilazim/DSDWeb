// SPDX-License-Identifier: GPL-3.0-or-later
import { fitsSpan } from '@dsdweb/shared';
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
}

type Verdict = { ok: true; priority: number; muted: boolean } | { ok: false; reason: BlockReason };

const slotKey = (site: string, freqHz: number, slot: 0 | 1 | null) => `${site}|${freqHz}|${slot ?? 'fdma'}`;
/** A repeat or update names the same call; a different talker on the same slot supersedes it. */
const sameCall = (a: TypedGrant, b: TypedGrant) =>
  a.kind === b.kind && a.tg === b.tg && (a.src === b.src || a.src === null || b.src === null);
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

  grant(grant: TypedGrant) {
    const now = this.clock();
    if (this.site !== null && grant.site !== this.site) return;
    if (now - grant.atMs > staleGrantMs) return;
    if (grant.freqHz <= 0) return;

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
        call.grant = grant;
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
      priority: verdict.priority,
      assignedAtMs: now,
      startedAtMs: null,
      lastGrantAtMs: now,
      lastVoiceAtMs: now,
      decoderCallId: null,
      endedAtMs: null,
    };
    this.callsByToken.set(call.token, call);
    this.slots.set(key, call.token);
    lane.calls.add(call.token);
    this.emit({ type: 'assign', lane: lane.id, freqHz: grant.freqHz, protocol: grant.protocol,
      generation: lane.generation, slotHint: grant.slot });
    this.emitLanes();
  }

  voiceEvent(event: VoiceCallEvent) {
    const lane = this.lanesById.get(event.lane);
    if (!lane || lane.generation !== event.generation) return;
    const call = this.callFor(lane, event.slot);
    if (!call) return;
    const now = this.clock();
    if (event.tg !== null) call.grant = { ...call.grant, tg: event.tg, src: event.src ?? call.grant.src };
    else if (event.src !== null) call.grant = { ...call.grant, src: event.src };
    if (event.enc !== null) call.grant = { ...call.grant, enc: event.enc };

    if (event.state === 'end') {
      this.endCall(call, event.reason ?? 'terminator', now);
      return;
    }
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

  /** The engine reset the lane for this generation; an old generation's acknowledgement is ignored. */
  laneReady(lane: string, generation: number) {
    const found = this.lanesById.get(lane);
    if (!found || found.generation !== generation) return;
    found.ready = true;
    this.emitLanes();
  }

  /** Expires acquisition and inactivity timers, ends hangtime, and releases ripe idle lanes but for the spare. */
  tick(nowMs: number = this.clock()) {
    let changed = false;
    for (const call of [...this.callsByToken.values()]) {
      const limit = call.state === 'active' ? inactivityTimeoutMs : acquireTimeoutMs;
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
    return { ok: true, priority: entry?.priority ?? 0, muted: this.mutedFor(grant.enc) };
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
      if (!call || call.grant.slot === null || call.grant.slot === grant.slot) return false;
    }
    return true;
  }

  private callFor(lane: Lane, slot: 0 | 1 | null) {
    const calls = [...lane.calls].map((token) => this.callsByToken.get(token)).filter((call): call is Call => !!call);
    return calls.find((call) => call.grant.slot === slot) ?? (calls.length === 1 ? calls[0] : undefined);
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

  private release(lane: Lane) {
    for (const token of [...lane.calls]) {
      const call = this.callsByToken.get(token);
      if (call) this.endCall(call, 'stopped', this.clock());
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
