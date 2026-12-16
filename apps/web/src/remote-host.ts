// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand } from '@dsdweb/shared';
import { HostService, openHostDb, openIdentity, type Topic } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { useReceiver } from './receiver-store';

const bridge: { command?: ApiCommand } = {};
let current: HostService | undefined;
let pending: Promise<HostService> | undefined;

/** The running decoder's command function; commands from clients reach the engine only through it. */
export function setHostCommand(command: ApiCommand | undefined) { bridge.command = command; }

function snapshot(): [Topic, unknown][] {
  const { status, system, calls, metrics, quality } = useReceiver.getState();
  return [
    ...(status ? [['status', status] as [Topic, unknown]] : []),
    ...(system ? [['system', system] as [Topic, unknown]] : []),
    ...(calls.length ? [['call', { type: 'call', seq: 0, slots: calls }] as [Topic, unknown]] : []),
    ...(metrics ? [['metrics', metrics] as [Topic, unknown]] : []),
    ...(quality ? [['quality', quality] as [Topic, unknown]] : []),
  ];
}

async function run(name: string, params?: Record<string, unknown>) {
  const command = bridge.command;
  if (!command) throw new Error('The decoder is not running.');
  const reply = await (command as (name: string, params?: Record<string, unknown>) => ReturnType<ApiCommand>)(name, params);
  if (!reply.ok) throw new Error(reply.error.message);
  return reply;
}

/** Tests only, and only in the e2e build (the production bundle drops this): the lock may lapse sooner than 60 s (never later). */
function testLockIdle(): number | undefined {
  if (typeof __E2E__ === 'undefined' || !__E2E__) return undefined;
  try {
    if (localStorage.getItem('dsdweb.remote.debug') !== '1') return undefined;
    const value = Number(localStorage.getItem('dsdweb.remote.lockIdleMs'));
    return Number.isInteger(value) && value >= 1000 && value < 60_000 ? value : undefined;
  } catch { return undefined; }
}

export function hostService(): Promise<HostService> {
  pending ??= (async () => {
    const [identity, db] = await Promise.all([openIdentity('host'), openHostDb()]);
    current = new HostService({ identity, db, command: run, snapshot, ...(testLockIdle() ? { lockIdleMs: testLockIdle() } : {}) });
    return current;
  })();
  pending.catch(() => { pending = undefined; });
  return pending;
}

const topicOf: Record<string, Topic> = {
  status: 'status', system: 'system', call: 'call', event: 'event', metrics: 'metrics', quality: 'quality', position: 'positions',
};

/** Sends a decoder telemetry frame to the connected clients. Each client's role decides what part of it, if any, leaves the host. */
export function forwardTelemetry(message: { type: string }) {
  const topic = topicOf[message.type];
  if (topic && current?.enabled) current.publish(topic, message);
}

export function liveHostService() { return current; }

/** The host service, once it has opened its stores, and a counter that changes whenever members, clients or the audit log do. */
export function useHostService() {
  const [service, setService] = useState<HostService | undefined>(current);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => { hostService().then(setService, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))); }, []);
  useEffect(() => {
    if (!service) return;
    const bump = () => setRevision((n) => n + 1);
    const offChange = service.onChange(bump);
    const offAudit = service.audit.onChange(bump);
    return () => { offChange(); offAudit(); };
  }, [service]);
  return { service, error, revision };
}
