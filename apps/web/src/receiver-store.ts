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
  events: ApiEventRow[];
}

export const useReceiver = create<Receiver>(() => ({ phase: 'Ready', error: '', calls: [], events: [] }));

export function startReceiver() {
  useReceiver.setState({ phase: 'Starting', error: '', calls: [], events: [], system: undefined, status: undefined });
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
        return { calls: [...slots.values()].sort((left, right) => left.slot - right.slot) };
      });
      break;
    case 'system':
      useReceiver.setState(({ system }) => ({ system: {
        ...message,
        protocol: message.protocol || system?.protocol,
      } }));
      break;
    case 'status':
      useReceiver.setState({ status: message });
      break;
    case 'event':
      useReceiver.setState(({ events }) => {
        const index = events.findIndex((row) => eventKey(row) === eventKey(message.row));
        if (index === -1) return { events: [message.row, ...events].slice(0, 500) };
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
