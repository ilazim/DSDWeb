// SPDX-License-Identifier: GPL-3.0-or-later
import { hasPermission, maxDelaySeconds, talkgroupLimit, type Role } from '../permissions';
import type { ReceiveSelection } from '../protocol';

export interface CallInfo {
  slot: number;
  tg_id: number;
  enc: boolean | null;
  kind?: 'group' | 'private' | 'data' | 'other';
  callId?: string;
  tg_text?: string;
  protocol_label?: string;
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

  update(frame: unknown, now: number) {
    const slots = (frame as { slots?: unknown } | null)?.slots;
    if (!Array.isArray(slots)) return;
    for (const raw of slots) {
      if (typeof raw !== 'object' || raw === null) continue;
      const { slot, tg_id: tg, state, enc, tg_text: text, protocol_label: label } = raw as Record<string, unknown>;
      if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot > 7) continue;
      const entry = this.#slots.get(slot);
      if (state === 2 && typeof tg === 'number' && Number.isInteger(tg) && tg >= 0) {
        const info: CallInfo = { slot, tg_id: tg, enc: Boolean(enc) };
        if (typeof text === 'string') info.tg_text = text.slice(0, 64);
        if (typeof label === 'string') info.protocol_label = label.slice(0, 32);
        this.#slots.set(slot, { info, active: true, endedAt: 0 });
      } else if (entry?.active) {
        entry.active = false;
        entry.endedAt = now;
      }
    }
  }

  /** Active calls; when none is active, the ones that ended within the hold time. Empty means the audio is unattributed. */
  current(now: number): CallInfo[] {
    const active: CallInfo[] = [];
    const held: CallInfo[] = [];
    for (const entry of this.#slots.values()) {
      if (entry.active) active.push(entry.info);
      else if (now - entry.endedAt <= this.holdMs) held.push(entry.info);
    }
    return active.length ? active : held;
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
  const limit = talkgroupLimit(role);
  const muted = new Set(role.mutedTalkgroups ?? []);
  const decrypted = hasPermission(role, 'audio.decrypted');
  const selected = selection?.kind === 'only' ? new Set(selection.ids) : undefined;
  return (calls) => {
    if (!calls.length) return closed;
    for (const call of calls) {
      const group = call.kind === undefined || call.kind === 'group';
      if (limit && (!group || !limit.has(call.tg_id))) return closed;
      if ((group && muted.has(call.tg_id)) || call.enc === null || (call.enc && !decrypted)) return closed;
      if (selected && (!group || !selected.has(call.tg_id))) return closed;
    }
    return { pass: true, calls };
  };
}

export const clampDelayMs = (seconds: number | undefined): number => {
  if (!seconds || !Number.isFinite(seconds)) return 0;
  return Math.round(Math.min(Math.max(seconds, 0), maxDelaySeconds) * 1000);
};

interface Entry<T> { at: number; durationMs: number; value: T }

/**
 * Holds items for the listener delay. Memory is bounded three ways: the delay is clamped to the maximum,
 * the queued audio never exceeds the delay plus a slack, and the item count has a hard cap. The oldest items go first.
 */
export class DelayLine<T> {
  #items: Entry<T>[] = [];
  #head = 0;
  #queuedMs = 0;
  #delayMs = 0;
  /** Dropped because the line was full, and dropped because they were released too late to be useful. */
  overflowed = 0;
  skipped = 0;

  constructor(delayMs = 0, readonly options: { slackMs?: number; maxItems?: number; maxLateMs?: number } = {}) {
    this.setDelay(delayMs);
  }

  get delayMs() { return this.#delayMs; }
  get size() { return this.#items.length - this.#head; }
  get queuedMs() { return this.#queuedMs; }
  get capacityMs() { return this.#delayMs + (this.options.slackMs ?? 2000); }

  setDelay(ms: number) {
    this.#delayMs = Math.min(Math.max(Number.isFinite(ms) ? Math.round(ms) : 0, 0), maxDelaySeconds * 1000);
  }

  push(value: T, now: number, durationMs: number) {
    this.#items.push({ at: now, durationMs, value });
    this.#queuedMs += durationMs;
    const maxItems = this.options.maxItems ?? 20_000;
    while (this.size > 1 && (this.#queuedMs > this.capacityMs || this.size > maxItems)) { this.#drop(); this.overflowed++; }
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

  clear() { this.#items = []; this.#head = 0; this.#queuedMs = 0; }

  /** Permanently drops queued values that are no longer allowed, retaining arrival times and order. */
  discard(matches: (value: T) => boolean): number {
    const before = this.size;
    const kept = this.#items.slice(this.#head).filter((entry) => !matches(entry.value));
    this.#items = kept;
    this.#head = 0;
    this.#queuedMs = kept.reduce((total, entry) => total + entry.durationMs, 0);
    return before - kept.length;
  }

  #drop() {
    const entry = this.#items[this.#head]!;
    this.#items[this.#head++] = undefined as never;
    this.#queuedMs -= entry.durationMs;
    if (this.#head >= this.#items.length) { this.#items = []; this.#head = 0; this.#queuedMs = 0; }
  }
}
