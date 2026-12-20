// SPDX-License-Identifier: GPL-3.0-or-later
import { hasPermission, maxDelaySeconds, type Role } from '../permissions';
import type { ReceiveSelection } from '../protocol';
import { callKind, callPolicy, validTalkgroup } from '../call-policy';
import type { CallIdentity } from '../call-policy';

export interface CallInfo extends CallIdentity {
  slot: number;
  callId?: string;
  tg_text?: string;
  protocol_label?: string;
  /** Set by the host for an encrypted call whose audio it forwards: the decoder applied a key. It does not say the audio is intelligible. */
  decrypted?: boolean;
}

interface Tracked { info: CallInfo; active: boolean; endedAt: number }

/**
 * The host's own view of the current call per slot, from the unfiltered `call` topic. PCM carries no talkgroup,
 * so every block is judged by what the decoder says is on the air when the block arrives.
 */
export class CallTracker {
  readonly #slots = new Map<number, Tracked>();
  /** How long a slot that just ended still labels trailing audio. */
  constructor(readonly holdMs = 800) {}

  update(frame: unknown, now: number): string[] {
    const slots = (frame as { slots?: unknown } | null)?.slots;
    if (!Array.isArray(slots)) return [];
    const seen = new Set<number>();
    const revoked: string[] = [];
    for (const raw of slots) {
      if (typeof raw !== 'object' || raw === null) continue;
      const { slot, tg_id: tg, state, enc, kind, call_epoch: epoch, tg_text: text, protocol_label: label } = raw as Record<string, unknown>;
      if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot > 7) continue;
      seen.add(slot);
      const entry = this.#slots.get(slot);
      if (state === 2 && validTalkgroup(tg)) {
        const info: CallInfo = { slot, tg_id: tg, enc: typeof enc === 'boolean' ? enc : null, kind: callKind(kind) };
        if (typeof epoch === 'string') info.callId = `legacy:${slot}:${epoch}`;
        if (entry?.info.callId && info.callId === entry.info.callId && (info.enc !== entry.info.enc
          || info.tg_id !== entry.info.tg_id || info.kind !== entry.info.kind)) revoked.push(info.callId);
        if (typeof text === 'string') info.tg_text = text.slice(0, 64);
        if (typeof label === 'string') info.protocol_label = label.slice(0, 32);
        this.#slots.set(slot, { info, active: true, endedAt: 0 });
      } else if (state === 2) {
        this.#slots.set(slot, { info: { slot, tg_id: -1, enc: null, kind: 'other' }, active: true, endedAt: 0 });
      } else if (entry?.active) {
        entry.active = false;
        entry.endedAt = now;
      }
    }
    for (const [slot, entry] of this.#slots) {
      if (!seen.has(slot) && entry.active) { entry.active = false; entry.endedAt = now; }
    }
    return revoked;
  }

  /** Possible contributors to an untagged block, including recently ended sibling slots. */
  current(now: number): CallInfo[] {
    const active: CallInfo[] = [];
    const held: CallInfo[] = [];
    for (const entry of this.#slots.values()) {
      if (entry.active) active.push(entry.info);
      else if (now - entry.endedAt <= this.holdMs) held.push(entry.info);
    }
    // Legacy PCM cannot distinguish current voices from a sibling slot's trailing samples.
    return [...active, ...held];
  }

  clear() { this.#slots.clear(); }
}

export interface Gate { pass: boolean; calls: readonly CallInfo[] }
const closed: Gate = { pass: false, calls: [] };

/**
 * Compiles the audio rules of a role once. The result decides, for the calls on the air, whether a block may reach
 * this client. Deny by default: no `audio.listen`, no known call, any call outside the talkgroup limit, muted, or
 * encrypted without `audio.decrypted` all give silence. Stereo (DMR) output can repeat one slot on both channels, so
 * slots cannot be separated: one disallowed call silences the whole block.
 */
export function compileGate(role: Role | undefined, selection?: ReceiveSelection): (calls: readonly CallInfo[]) => Gate {
  if (!role || !hasPermission(role, 'audio.listen')) return () => closed;
  const permits = callPolicy(role, selection, true);
  return (calls) => {
    if (!calls.length || !calls.every(permits)) return closed;
    return { pass: true, calls };
  };
}

export const clampDelayMs = (seconds: number | undefined): number => {
  if (!seconds || !Number.isFinite(seconds)) return 0;
  return Math.round(Math.min(Math.max(seconds, 0), maxDelaySeconds) * 1000);
};

interface Entry<T> { at: number; durationMs: number; value: T; weight: number }

/**
 * Holds items for the listener delay. Memory is bounded three ways: the delay is clamped to the maximum,
 * the queued audio never exceeds the delay plus a slack, and the item count has a hard cap. The oldest items go first.
 */
export class DelayLine<T> {
  #items: Entry<T>[] = [];
  #head = 0;
  #queuedMs = 0;
  #queuedWeight = 0;
  #delayMs = 0;
  /** Dropped because the line was full, and dropped because they were released too late to be useful. */
  overflowed = 0;
  skipped = 0;

  constructor(delayMs = 0, readonly options: { slackMs?: number; maxItems?: number; maxLateMs?: number; maxWeight?: number } = {}) {
    this.setDelay(delayMs);
  }

  get delayMs() { return this.#delayMs; }
  get size() { return this.#items.length - this.#head; }
  get queuedMs() { return this.#queuedMs; }
  get capacityMs() { return this.#delayMs + (this.options.slackMs ?? 2000); }

  setDelay(ms: number) {
    this.#delayMs = Math.min(Math.max(Number.isFinite(ms) ? Math.round(ms) : 0, 0), maxDelaySeconds * 1000);
  }

  push(value: T, now: number, durationMs: number, weight = 1) {
    this.#items.push({ at: now, durationMs, value, weight });
    this.#queuedMs += durationMs;
    this.#queuedWeight += weight;
    const maxItems = this.options.maxItems ?? 20_000;
    const maxWeight = this.options.maxWeight ?? Infinity;
    while ((this.size > 1 && (this.#queuedMs > this.capacityMs || this.size > maxItems)) || this.#queuedWeight > maxWeight) {
      this.#drop();
      this.overflowed++;
    }
  }

  /** Items whose delay has passed, oldest first. Items more than `maxLateMs` overdue (the delay was shortened) are skipped. */
  release(now: number): T[] {
    const out: T[] = [];
    const maxLate = this.options.maxLateMs ?? 2000;
    while (this.#head < this.#items.length) {
      const entry = this.#items[this.#head]!;
      const due = entry.at + this.#delayMs;
      if (due > now) break;
      this.#drop();
      if (now - due > maxLate) this.skipped++;
      else out.push(entry.value);
    }
    if (this.#head > 1024 && this.#head * 2 > this.#items.length) { this.#items = this.#items.slice(this.#head); this.#head = 0; }
    return out;
  }

  clear() { this.#items = []; this.#head = 0; this.#queuedMs = 0; this.#queuedWeight = 0; }

  /** Permanently drops queued values that are no longer allowed, retaining arrival times and order. */
  discard(matches: (value: T) => boolean, weightOf?: (value: T) => number): number {
    const before = this.size;
    const kept = this.#items.slice(this.#head).filter((entry) => !matches(entry.value));
    this.#items = kept;
    this.#head = 0;
    this.#queuedMs = 0;
    this.#queuedWeight = 0;
    for (const entry of kept) {
      if (weightOf) entry.weight = weightOf(entry.value);
      this.#queuedMs += entry.durationMs;
      this.#queuedWeight += entry.weight;
    }
    return before - kept.length;
  }

  #drop() {
    const entry = this.#items[this.#head]!;
    this.#items[this.#head++] = undefined as never;
    this.#queuedMs -= entry.durationMs;
    this.#queuedWeight -= entry.weight;
    if (this.#head >= this.#items.length) { this.#items = []; this.#head = 0; this.#queuedMs = 0; }
  }
}
