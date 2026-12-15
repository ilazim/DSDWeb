// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from 'vitest';
import { createSyncScheduler, type SchedulerEnv } from './scheduler';

function fakeEnv() {
  let tick = () => {};
  let wake = () => {};
  let held = false;
  const env: SchedulerEnv & { isOnline: boolean; stopped: number } = {
    isOnline: true, stopped: 0,
    online() { return this.isOnline; },
    async withLock(_name, wait, job) {
      if (held && !wait) return false;
      held = true;
      try { await job(); return true; } finally { held = false; }
    },
    setInterval(callback) { tick = callback; return () => { env.stopped++; }; },
    onWake(callback) { wake = callback; return () => { env.stopped++; }; },
  };
  return { env, tick: () => tick(), wake: () => wake(), hold: (value: boolean) => { held = value; } };
}

test('syncs on start, interval, wake and manual request, and records the time', async () => {
  const f = fakeEnv();
  const run = vi.fn(async () => {});
  const scheduler = createSyncScheduler({ run, env: f.env, now: () => 42 });
  scheduler.start();
  await vi.waitFor(() => expect(scheduler.state.lastSyncAt).toBe(42));
  expect(run).toHaveBeenCalledTimes(1);
  const idle = () => vi.waitFor(() => expect(scheduler.state.status).toBe('idle'));
  f.tick(); await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2)); await idle();
  f.wake(); await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3)); await idle();
  expect(await scheduler.syncNow()).toBe(true);
  expect(run).toHaveBeenCalledTimes(4);
});

test('does nothing offline or after stop, and leaves the lock holder alone', async () => {
  const f = fakeEnv();
  const run = vi.fn(async () => {});
  const scheduler = createSyncScheduler({ run, env: f.env });
  f.env.isOnline = false;
  expect(await scheduler.syncNow()).toBe(false);
  f.env.isOnline = true;
  f.hold(true);
  scheduler.start();
  await Promise.resolve();
  expect(run).not.toHaveBeenCalled();
  expect(scheduler.state.status).toBe('idle');
  scheduler.stop();
  expect(f.env.stopped).toBe(2);
});

test('shares one run between concurrent requests and reports failures then recovers', async () => {
  const f = fakeEnv();
  let fail = true;
  const run = vi.fn(async () => { if (fail) throw new Error('Network down'); });
  const scheduler = createSyncScheduler({ run, env: f.env });
  const [a, b] = await Promise.all([scheduler.syncNow(), scheduler.syncNow()]);
  expect([a, b]).toEqual([false, false]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(scheduler.state).toMatchObject({ status: 'error', error: 'Network down' });
  fail = false;
  expect(await scheduler.syncNow()).toBe(true);
  expect(scheduler.state.status).toBe('idle');
  expect(scheduler.state.error).toBeUndefined();
});
