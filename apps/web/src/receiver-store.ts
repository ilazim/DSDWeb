// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiEventRow, ApiTelemetry, CallSlot } from '@dsdweb/shared';
import { create } from 'zustand';

type ReceiverMessage = ApiTelemetry<'call' | 'event' | 'status' | 'system'>;
export type ReplayState = 'Ready' | 'Starting' | 'Decoding' | 'Stopping' | 'Stopped' | 'Replay complete' | 'Failed';

interface Receiver {
  phase: ReplayState;
  error: string;
  calls: CallSlot[];
  system?: ApiTelemetry<'system'>;
  status?: ApiTelemetry<'status'>;
  lastSync?: number;
  nac?: number;
  events: ApiEventRow[];
}

export const useReceiver = create<Receiver>(() => ({ phase: 'Ready', error: '', calls: [], events: [] }));

export function startReceiver() {
  useReceiver.setState({ phase: 'Starting', error: '', calls: [], events: [], system: undefined, status: undefined,
    lastSync: undefined, nac: undefined });
}

export function receive(message: ReceiverMessage) {
  switch (message.type) {
    case 'call':
      useReceiver.setState(({ calls }) => {
        // Keep the last identified call in each slot after idle/EOF telemetry clears it.
        const slots = new Map<number, CallSlot>(calls.map((call) => [call.slot, { ...call, state: 3 }]));
        for (const call of message.slots) {
          if (call.state === 1) continue;
          const previous = slots.get(call.slot);
          if (previous && call.state === 3 && !call.tg_id && !call.src_id && !call.tg_text && !call.src_text) continue;
          slots.set(call.slot, call);
        }
        const nac = message.slots.find((call) => call.receive_kind === 3 && call.receive_known)?.receive_value;
        return { calls: [...slots.values()].sort((left, right) => left.slot - right.slot),
          ...(nac !== undefined && { nac }) };
      });
      break;
    case 'system':
      useReceiver.setState(({ system, lastSync }) => ({
        // EOF emits a no-carrier snapshot; keep the last reception's system information.
        system: message.synctype < 0 && system?.synctype !== undefined && system.synctype >= 0 ? system : message,
        lastSync: message.synctype >= 0 ? message.synctype : lastSync,
      }));
      break;
    case 'status':
      useReceiver.setState(({ lastSync }) => ({ status: message, lastSync: message.synctype >= 0 ? message.synctype : lastSync }));
      break;
    case 'event':
      useReceiver.setState(({ events }) => {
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

export function eventKey(row: ApiEventRow) {
  return `${row.ring}:${row.slot}:${row.push}`;
}
