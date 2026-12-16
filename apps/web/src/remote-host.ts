// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineAudio } from '@dsdweb/engine';
import { defaultReceiverId, HostAudio, HostService, openHostDb, openIdentity, type Health, type HostServiceOptions, type ReceiverInfo, type ReceiverState, type Topic } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { monitorHostHealth } from './host-health';
import { hostRecordingHistory, openHostRecording } from './host-recordings';
import { useLists } from './lists-store';
import { forgetReceiverRadioNames, loadRadioNames, lookupRadioName, useRadioNames } from './radio-names';
import { useReceiver } from './receiver-store';

interface ReceiverSession extends ReceiverInfo {
  store: typeof useReceiver;
  audio: EngineAudio;
  control(name: string, params: Record<string, unknown> | undefined, stillAllowed: () => boolean): Promise<unknown>;
  controls(): Health['controls'];
}
const sessions = new Map<string, ReceiverSession>();
let current: HostService | undefined;
let pending: Promise<HostService> | undefined;

export function registerHostReceiver(id: string, config: Omit<ReceiverSession, 'id' | 'input' | 'up' | 'lastDecodeAt' | 'recovery'>) {
  const session: ReceiverSession = { ...config, id, input: 'none', up: false };
  sessions.set(id, session);
  const { name } = session;
  current?.setReceiver({ id, name, input: 'none', up: false });
  return () => {
    if (sessions.get(id) !== session) return;
    sessions.delete(id);
    forgetReceiverRadioNames(id);
    hostAudio.resetInput(id);
    if (id === defaultReceiverId) current?.receiverState(id, { up: false, input: 'none', recovery: null });
    else current?.removeReceiver(id);
  };
}

export function refreshHostReceiverControls(id: string) { current?.refreshReceiverControls(id); }

export function setHostReceiverState(id: string, state: ReceiverState) {
  const session = sessions.get(id);
  if (!session) return;
  Object.assign(session, { ...(state.input && { input: state.input }), ...(state.up !== undefined && { up: state.up }) });
  if (state.resetDecode) {
    delete session.lastDecodeAt;
    current?.publish('call', { type: 'call', seq: 0, slots: [] }, id);
  }
  if (state.recovery === null) delete session.recovery;
  else if (state.recovery !== undefined) session.recovery = state.recovery;
  current?.receiverState(id, state);
}

function snapshot(id: string): [Topic, unknown][] {
  const state = sessions.get(id)?.store.getState();
  if (!state) return [];
  const { status, system, calls, metrics, quality } = state;
  return [
    ...(status ? [['status', status] as [Topic, unknown]] : []),
    ...(system ? [['system', system] as [Topic, unknown]] : []),
    ...(calls.length ? [['call', { type: 'call', seq: 0, slots: calls }] as [Topic, unknown]] : []),
    ...(metrics ? [['metrics', metrics] as [Topic, unknown]] : []),
    ...(quality ? [['quality', quality] as [Topic, unknown]] : []),
  ];
}

async function run(name: string, params: Record<string, unknown> | undefined, receiver: string, stillAllowed: () => boolean) {
  const session = sessions.get(receiver);
  if (!session) throw new Error('The receiver is unavailable.');
  return session.control(name, params, () => sessions.get(receiver) === session && stillAllowed());
}

/** One mixer for every client. The app feeds it through `bindEngineAudio` and `onPcm` in `replay.ts`; it costs nothing with no client attached. */
export const hostAudio = new HostAudio();

export function receiverAudio(id: string) {
  const audio = sessions.get(id)?.audio;
  return audio && { ringFill: audio.ringFill, droppedFrames: audio.stats.overrunFrames + hostAudio.droppedFrames(id) };
}

/** Talkgroup names from the selected group list, or from all saved lists when none is selected. Only plain numeric selectors have a single id. */
function names(): { id: number; name: string }[] {
  const { groups, groupId } = useLists.getState();
  const rows = (groups.find((list) => list.id === groupId) ? [groups.find((list) => list.id === groupId)!] : groups).flatMap((list) => list.rows);
  return rows.filter((row) => /^\d+$/.test(row.selector) && row.name).map((row) => ({ id: Number(row.selector), name: row.name }));
}

/** History from the selected receiver, newest first; `before` is the offset to continue from. */
const history: NonNullable<HostServiceOptions['history']> = async (kind, page, receiver = defaultReceiverId, role) => {
  if (kind === 'recordings') return hostRecordingHistory(page, receiver, role);
  const events = sessions.get(receiver)?.store.getState().events ?? [];
  const start = page.before ?? 0;
  const items = events.slice(start, start + page.limit);
  return { items, ...(start + items.length < events.length ? { next: start + items.length } : {}) };
};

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
    await loadRadioNames(db).catch((error: unknown) => { db.close(); throw error; });
    current = new HostService({ identity, db, control: run, controls: (id) => sessions.get(id)?.controls(), snapshot, audio: hostAudio, names, history,
      recording: openHostRecording, radioNames: lookupRadioName,
      ...(testLockIdle() ? { lockIdleMs: testLockIdle() } : {}) });
    for (const { id, name, input, up, lastDecodeAt, recovery } of sessions.values()) current.setReceiver({ id, name, input, up, lastDecodeAt, recovery });
    monitorHostHealth(current);
    useLists.subscribe((state, before) => { if (state.groups !== before.groups || state.groupId !== before.groupId) current?.publishNames(); });
    useRadioNames.subscribe(({ receivers }, before) => {
      if (!current?.enabled) return;
      for (const [id, { store }] of sessions) {
        if (receivers.get(id) === before.receivers.get(id)) continue;
        const { calls } = store.getState();
        if (calls.length) current.publish('call', { type: 'call', seq: 0, slots: calls }, id);
      }
    });
    return current;
  })();
  pending.catch(() => { pending = undefined; });
  return pending;
}

const topicOf: Record<string, Topic> = {
  status: 'status', system: 'system', call: 'call', event: 'event', metrics: 'metrics', quality: 'quality', position: 'positions',
};

/** Sends a decoder telemetry frame to the connected clients. Each client's role decides what part of it, if any, leaves the host. */
export function forwardTelemetry(id: string, message: { type: string }, decoded: boolean) {
  if (decoded) {
    const session = sessions.get(id);
    if (session) session.lastDecodeAt = Date.now();
    current?.noteDecode(id);
  }
  const topic = topicOf[message.type];
  if (topic && current?.enabled) current.publish(topic, message, id);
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
