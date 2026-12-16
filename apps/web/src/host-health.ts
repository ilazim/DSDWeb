// SPDX-License-Identifier: GPL-3.0-or-later
import { lagMonitor, throttleLagMs, type HostService } from '@dsdweb/remote';
import { create } from 'zustand';

type WakeState = 'off' | 'requesting' | 'held' | 'released' | 'unsupported' | 'denied';
export const useHostHealth = create<{ wakeLock: WakeState; lagMs: number; throttled: boolean }>(() => ({
  wakeLock: 'off', lagMs: 0, throttled: false,
}));

/** Runs for the entire share, including when the console is on another tab. */
export function monitorHostHealth(service: HostService) {
  let active = false;
  let revision = 0;
  let sentinel: WakeLockSentinel | undefined;
  let lag: ReturnType<typeof lagMonitor> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const setWake = (wakeLock: WakeState) => useHostHealth.setState({ wakeLock });

  function visibility() {
    const request = ++revision;
    if (!document.hidden) {
      service.setThrottled(false);
      useHostHealth.setState({ throttled: false });
    }
    if (!navigator.wakeLock) return setWake('unsupported');
    if (document.hidden) return setWake('released');
    if (sentinel && !sentinel.released) return setWake('held');
    setWake('requesting');
    void navigator.wakeLock.request('screen').then((lock) => {
      if (request !== revision || !active || document.hidden) {
        void lock.release().catch(() => undefined);
        return;
      }
      sentinel = lock;
      setWake('held');
      lock.addEventListener('release', () => {
        if (sentinel !== lock) return;
        sentinel = undefined;
        if (active) setWake('released');
      }, { once: true });
    }).catch(() => { if (request === revision) setWake('denied'); });
  }

  service.onChange(() => {
    if (service.enabled === active) return;
    active = service.enabled;
    if (active) {
      document.addEventListener('visibilitychange', visibility);
      visibility();
      const monitor = lagMonitor();
      lag = monitor;
      timer = setInterval(() => {
        const lagMs = monitor.take();
        const throttled = document.hidden && lagMs >= throttleLagMs;
        useHostHealth.setState({ lagMs, throttled });
        service.setThrottled(throttled);
      }, 1000);
    } else {
      revision++;
      document.removeEventListener('visibilitychange', visibility);
      const lock = sentinel;
      sentinel = undefined;
      void lock?.release().catch(() => undefined);
      lag?.stop();
      clearInterval(timer);
      service.setThrottled(false);
      useHostHealth.setState({ wakeLock: 'off', lagMs: 0, throttled: false });
    }
  });
}
