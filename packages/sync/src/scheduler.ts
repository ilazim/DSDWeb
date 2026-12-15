// SPDX-License-Identifier: GPL-3.0-or-later
export interface SchedulerEnv {
  online(): boolean;
  /** Run `job` while holding the cross-tab lock. With `wait` false, resolve false instead of queueing behind another tab. */
  withLock(name: string, wait: boolean, job: () => Promise<void>): Promise<boolean>;
  setInterval(callback: () => void, ms: number): () => void;
  /** Subscribe to the tab becoming visible and the network coming back. */
  onWake(callback: () => void): () => void;
}

export interface SyncState { status: 'idle' | 'syncing' | 'error'; lastSyncAt?: number; error?: string }

export function browserEnv(): SchedulerEnv {
  return {
    online: () => navigator.onLine !== false,
    async withLock(name, wait, job) {
      if (!navigator.locks) { await job(); return true; }
      return navigator.locks.request(name, { ifAvailable: !wait }, async (lock) => {
        if (!lock) return false;
        await job();
        return true;
      });
    },
    setInterval(callback, ms) { const id = setInterval(callback, ms); return () => clearInterval(id); },
    onWake(callback) {
      const visible = () => { if (document.visibilityState === 'visible') callback(); };
      document.addEventListener('visibilitychange', visible);
      addEventListener('online', callback);
      return () => { document.removeEventListener('visibilitychange', visible); removeEventListener('online', callback); };
    },
  };
}

export interface SchedulerOptions {
  run(): Promise<unknown>;
  lockName?: string;
  intervalMs?: number;
  lastSyncAt?: number;
  env?: SchedulerEnv;
  now?: () => number;
}

export function createSyncScheduler(options: SchedulerOptions) {
  const { run, lockName = 'dsdweb-sync', intervalMs = 5 * 60_000, env = browserEnv(), now = Date.now } = options;
  let state: SyncState = { status: 'idle', lastSyncAt: options.lastSyncAt };
  let running: Promise<boolean> | undefined;
  let stops: (() => void)[] = [];
  const listeners = new Set<(state: SyncState) => void>();
  const set = (next: SyncState) => { state = next; listeners.forEach((listener) => listener(state)); };

  /** Resolves true when this tab synced, false when skipped (offline, stopped, or another tab holds the lock). */
  function syncNow(wait = true): Promise<boolean> {
    if (running) return running;
    if (!env.online()) return Promise.resolve(false);
    running = (async () => {
      try {
        const ran = await env.withLock(lockName, wait, async () => {
          set({ ...state, status: 'syncing', error: undefined });
          await run();
        });
        if (ran) set({ status: 'idle', lastSyncAt: now() });
        else set({ ...state, status: 'idle' });
        return ran;
      } catch (error) {
        set({ ...state, status: 'error', error: error instanceof Error ? error.message : String(error) });
        return false;
      } finally { running = undefined; }
    })();
    return running;
  }

  return {
    get state() { return state; },
    subscribe(listener: (state: SyncState) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    syncNow,
    /** Sync now, then on the interval, on tab wake and on reconnect. */
    start() {
      if (stops.length) return;
      const tick = () => { void syncNow(false); };
      stops = [env.setInterval(tick, intervalMs), env.onWake(tick)];
      tick();
    },
    stop() { stops.forEach((stop) => stop()); stops = []; },
  };
}
