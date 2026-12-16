// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand } from '@dsdweb/shared';
import { HostAudio, HostService, openHostDb, openIdentity, type Topic } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { useLists } from './lists-store';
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

/** One mixer for every client. The app feeds it through `bindEngineAudio` and `onPcm` in `replay.ts`; it costs nothing with no client attached. */
export const hostAudio = new HostAudio();

/** Talkgroup names from the selected group list, or from all saved lists when none is selected. Only plain numeric selectors have a single id. */
function names(): { id: number; name: string }[] {
  const { groups, groupId } = useLists.getState();
  const rows = (groups.find((list) => list.id === groupId) ? [groups.find((list) => list.id === groupId)!] : groups).flatMap((list) => list.rows);
  return rows.filter((row) => /^\d+$/.test(row.selector) && row.name).map((row) => ({ id: Number(row.selector), name: row.name }));
}

/** Past events for clients with `history.events`: the host's in-memory event list, newest first; `before` is the offset to continue from. */
async function history(kind: 'events' | 'recordings', page: { before?: number; limit: number }) {
  if (kind !== 'events') return { items: [] };
  const { events } = useReceiver.getState();
  const start = page.before ?? 0;
  const items = events.slice(start, start + page.limit);
  return { items, ...(start + items.length < events.length ? { next: start + items.length } : {}) };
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
    current = new HostService({ identity, db, command: run, snapshot, audio: hostAudio, names, history, ...(testLockIdle() ? { lockIdleMs: testLockIdle() } : {}) });
    useLists.subscribe((state, before) => { if (state.groups !== before.groups || state.groupId !== before.groupId) current?.publishNames(); });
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
