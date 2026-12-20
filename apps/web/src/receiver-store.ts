// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiEventRow, ApiTelemetry, CallSlot, RadioPosition } from '@dsdweb/shared';
import type { LaneView } from '@dsdweb/trunking';
import { create } from 'zustand';
import { hear, resetHeardSession } from './heard-store';

type ReceiverMessage = ApiTelemetry<'call' | 'event' | 'status' | 'system' | 'metrics' | 'quality' | 'positions'>;
export type ReplayState = 'Ready' | 'Starting' | 'Decoding' | 'Stopping' | 'Stopped' | 'Replay complete' | 'Failed' | 'Recovering RTL-SDR';

export type ReceiverCall = CallSlot & { callId?: string };

interface Receiver {
  phase: ReplayState;
  error: string;
  calls: ReceiverCall[];
  system?: ApiTelemetry<'system'>;
  status?: ApiTelemetry<'status'>;
  lastSync?: number;
  nac?: number;
  events: ApiEventRow[];
  metrics?: ApiTelemetry<'metrics'>;
  quality?: ApiTelemetry<'quality'>;
  positions: RadioPosition[];
  log: string[];
  /** Voice channels a grant sent the receiver to this session (vc_freq_hz); neighbour-site announcements are never here. */
  grantedHz: number[];
  spanLanes?: readonly LaneView[];
  spanCenterHz?: number;
  outsideSpanHz?: number;
  laneError?: string;
}

export const LOG_LIMIT = 500;

export const createReceiver = () => create<Receiver>(() => ({ phase: 'Ready', error: '', calls: [], events: [], positions: [], log: [], grantedHz: [] }));
export const useReceiver = createReceiver();

export function startReceiver(store = useReceiver, phase: 'Starting' | 'Recovering RTL-SDR' = 'Starting') {
  if (store === useReceiver) resetHeardSession();
  store.setState({ phase, error: '', calls: [], events: [], system: undefined, status: undefined,
    lastSync: undefined, nac: undefined, metrics: undefined, quality: undefined, positions: [], log: [], grantedHz: [],
    spanLanes: undefined, spanCenterHz: undefined, outsideSpanHz: undefined, laneError: undefined });
}

/** Append decoder text lines, newest last, keeping the most recent LOG_LIMIT. Blank lines are dropped. */
export function appendLog(lines: string[], store = useReceiver) {
  const text = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trimEnd()).filter(Boolean);
  if (!text.length) return;
  store.setState(({ log }) => ({ log: [...log, ...text].slice(-LOG_LIMIT) }));
}

/** The distinct voice channels a session's grants named, lowest first; 0 and repeats add nothing. */
export function grantedFrequencies(known: readonly number[], vc?: number) {
  return vc && vc > 0 && !known.includes(vc) ? [...known, vc].sort((a, b) => a - b) : known as number[];
}

export function receive(message: ReceiverMessage, store = useReceiver) {
  if (store === useReceiver && (message.type === 'system' || message.type === 'call' || message.type === 'event')) hear(message);
  switch (message.type) {
    case 'metrics':
      store.setState({ metrics: message });
      break;
    case 'quality':
      store.setState({ quality: message });
      break;
    case 'position':
      if (!Number.isFinite(message.lat) || !Number.isFinite(message.lon)
        || Math.abs(message.lat) > 90 || Math.abs(message.lon) > 180) break;
      store.setState(({ positions }) => ({
        positions: [message, ...positions.filter((entry) => positionKey(entry) !== positionKey(message))].slice(0, 200),
      }));
      break;
    case 'call':
      store.setState(({ calls }) => {
        // Keep the last identified call in each slot after idle/EOF telemetry clears it.
        const slots = new Map<number, CallSlot>(calls.map((call) => [call.slot, { ...call, state: 3 }]));
        for (const call of message.slots) {
          if (call.state === 1) continue;
          const previous = slots.get(call.slot);
          if (previous && call.state === 3 && !call.tg_id && !call.src_id && !call.tg_text && !call.src_text) continue;
          // The decoder may lose the carrier record at EOF. Retain the scope of the same ended call, never a new call.
          const scope = call.radio_scope ?? (call.state === 3 && call.call_epoch !== undefined
            && call.call_epoch === previous?.call_epoch && call.src_id === previous.src_id ? previous.radio_scope : undefined);
          slots.set(call.slot, scope === call.radio_scope ? call : { ...call, radio_scope: scope });
        }
        const nac = message.slots.find((call) => call.receive_kind === 3 && call.receive_known)?.receive_value;
        return { calls: [...slots.values()].sort((left, right) => left.slot - right.slot),
          ...(nac !== undefined && { nac }) };
      });
      break;
    case 'system':
      store.setState(({ system, lastSync, grantedHz }) => ({
        // EOF emits a no-carrier snapshot; keep the last reception's system information.
        system: message.synctype < 0 && system?.synctype !== undefined && system.synctype >= 0 ? system : message,
        lastSync: message.synctype >= 0 ? message.synctype : lastSync,
        grantedHz: grantedFrequencies(grantedHz, message.vc_freq_hz),
      }));
      break;
    case 'status':
      store.setState(({ lastSync }) => ({ status: message, lastSync: message.synctype >= 0 ? message.synctype : lastSync }));
      break;
    case 'event':
      store.setState(({ events }) => {
        const index = events.findIndex((row) => eventKey(row) === eventKey(message.row));
        if (index === -1) {
          const nac = message.row.access_code_kind === 2 ? message.row.access_code : undefined;
          return { events: [message.row, ...events].slice(0, 500), ...(nac !== undefined && { nac }) };
        }
        const updated = [...events];
        updated[index] = message.row;
        return { events: updated };
      });
      break;
  }
}

export function positionKey(report: RadioPosition) {
  const sender = !(report.flags & 3) && (report.source_id || report.source_text);
  const scope = report.sender_scope;
  return sender ? JSON.stringify([report.protocol, scope?.kind, scope?.a, scope?.b, sender])
    : `${report.pos_stream}:${report.pos_seq}`;
}

export function eventKey(row: ApiEventRow) {
  return `${row.ring}:${row.slot}:${row.push}`;
}
