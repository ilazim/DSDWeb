// SPDX-License-Identifier: GPL-3.0-or-later
import { hasPermission, permissions, type Role } from './permissions';

/** The control lock lapses after this long without a control command from its holder. */
export const lockIdleMs = 60_000;
const maxRequests = 16;

export interface LockParty { clientKey: string; name: string }

export type LockEvent =
  | { type: 'acquired' | 'released' | 'expired'; holder: LockParty }
  | { type: 'taken'; holder: LockParty; previous?: LockParty }
  | { type: 'requested'; holder?: LockParty; requester: LockParty };

export interface LockSnapshot { holder?: LockParty; requests: LockParty[]; idleLeftMs?: number }

export interface LockState {
  holder: { name: string; you: boolean } | null;
  /** Names of the clients that asked for the lock. Only the holder and a member manager see them. */
  requests: string[];
  idleLeftMs?: number;
}

/** Whether a role may take part in the lock at all: it needs at least one control permission. */
export const hasControl = (role: Role) => permissions.some((permission) => permission.startsWith('control.') && hasPermission(role, permission));

/** Whether a role may take the lock from its holder. */
export const mayTakeOver = (role: Role) => hasControl(role) && hasPermission(role, 'members.manage');

/**
 * One controller at a time. The first control command (or an explicit acquire) takes a free lock; everyone else is refused
 * until it is released, taken over by a member manager, or idle for `idleMs`. Expiry is checked on every call and by `tick()`.
 */
export class ControlLock {
  #holder?: LockParty & { last: number };
  readonly #requests = new Map<string, string>();
  readonly #events: ((event: LockEvent) => void)[] = [];
  readonly #changes: (() => void)[] = [];
  readonly #idleMs: number;
  readonly #now: () => number;

  constructor(options: { idleMs?: number; now?: () => number } = {}) {
    this.#idleMs = options.idleMs ?? lockIdleMs;
    this.#now = options.now ?? Date.now;
  }

  onEvent(listener: (event: LockEvent) => void) { this.#events.push(listener); }
  onChange(listener: () => void) { this.#changes.push(listener); }

  #emit(event?: LockEvent) {
    if (event) this.#events.forEach((listener) => listener(event));
    this.#changes.forEach((listener) => listener());
  }

  /** Releases an idle lock. Returns true if it expired. */
  tick(): boolean {
    const holder = this.#holder;
    if (!holder || this.#now() - holder.last < this.#idleMs) return false;
    this.#holder = undefined;
    this.#emit({ type: 'expired', holder: { clientKey: holder.clientKey, name: holder.name } });
    return true;
  }

  snapshot(): LockSnapshot {
    this.tick();
    const holder = this.#holder;
    return {
      ...(holder ? { holder: { clientKey: holder.clientKey, name: holder.name }, idleLeftMs: Math.max(0, this.#idleMs - (this.#now() - holder.last)) } : {}),
      requests: [...this.#requests].map(([clientKey, name]) => ({ clientKey, name })),
    };
  }

  /** The lock check for one control command: a free lock is taken, the holder's activity is refreshed, anyone else is refused. */
  guard(clientKey: string, name: string): boolean {
    this.tick();
    const holder = this.#holder;
    if (holder && holder.clientKey !== clientKey) return false;
    if (holder) { holder.last = this.#now(); return true; }
    return this.acquire(clientKey, name);
  }

  /** Checks the same grant after an asynchronous operation, including release and reacquisition by the same device. */
  lease(clientKey: string): () => boolean {
    const grant = this.#holder;
    return () => {
      this.tick();
      return grant?.clientKey === clientKey && this.#holder === grant;
    };
  }

  acquire(clientKey: string, name: string): boolean {
    this.tick();
    const holder = this.#holder;
    if (holder) {
      if (holder.clientKey !== clientKey) return false;
      holder.last = this.#now();
      return true;
    }
    this.#requests.delete(clientKey);
    this.#holder = { clientKey, name, last: this.#now() };
    this.#emit({ type: 'acquired', holder: { clientKey, name } });
    return true;
  }

  /** Asks for the lock: a free one is granted, otherwise the holder sees the request. */
  request(clientKey: string, name: string): 'granted' | 'queued' | 'full' {
    this.tick();
    if (!this.#holder || this.#holder.clientKey === clientKey) return this.acquire(clientKey, name) ? 'granted' : 'queued';
    if (!this.#requests.has(clientKey) && this.#requests.size >= maxRequests) return 'full';
    this.#requests.set(clientKey, name);
    this.#emit({ type: 'requested', holder: { clientKey: this.#holder.clientKey, name: this.#holder.name }, requester: { clientKey, name } });
    return 'queued';
  }

  release(clientKey: string): boolean {
    const holder = this.#holder;
    if (!holder || holder.clientKey !== clientKey) return false;
    this.#holder = undefined;
    this.#emit({ type: 'released', holder: { clientKey, name: holder.name } });
    return true;
  }

  /** A member manager (or the host itself) takes the lock whoever holds it. */
  takeOver(clientKey: string, name: string): boolean {
    this.tick();
    const previous = this.#holder ? { clientKey: this.#holder.clientKey, name: this.#holder.name } : undefined;
    this.#requests.delete(clientKey);
    this.#holder = { clientKey, name, last: this.#now() };
    this.#emit({ type: 'taken', holder: { clientKey, name }, ...(previous && previous.clientKey !== clientKey ? { previous } : {}) });
    return true;
  }

  /** The host's own owner frees the lock without holding it. */
  forceRelease(): boolean {
    const holder = this.#holder;
    if (!holder) return false;
    this.#holder = undefined;
    this.#emit({ type: 'released', holder: { clientKey: holder.clientKey, name: holder.name } });
    return true;
  }

  /** A client left, was removed, or lost its control permissions: it holds and asks for nothing any more. */
  drop(clientKey: string): void {
    const wasRequesting = this.#requests.delete(clientKey);
    if (!this.release(clientKey) && wasRequesting) this.#emit();
  }
}

/** What one client may be told about the lock; undefined for roles with no control permission. */
export function lockStateFor(snapshot: LockSnapshot, clientKey: string, role: Role): LockState | undefined {
  if (!hasControl(role)) return undefined;
  const holder = snapshot.holder;
  const seesRequests = holder?.clientKey === clientKey || mayTakeOver(role);
  return {
    holder: holder ? { name: holder.name, you: holder.clientKey === clientKey } : null,
    requests: seesRequests ? snapshot.requests.map((request) => request.name) : [],
    ...(snapshot.idleLeftMs === undefined ? {} : { idleLeftMs: Math.round(snapshot.idleLeftMs) }),
  };
}
