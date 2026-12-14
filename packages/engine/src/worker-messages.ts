// SPDX-License-Identifier: GPL-3.0-or-later
import type { VoiceMode } from './index';

export type EngineInput =
  | { kind: 'wav'; data: Uint8Array }
  | { kind: 'iq'; data: Uint8Array; sidecar: string };

export type ToWorker =
  | { type: 'start'; moduleUrl: string; input: EngineInput; mode: VoiceMode; replayRate?: 'fast' | 'realtime' }
  | { type: 'ndjson'; text: string }
  | { type: 'decode' };

export type FromWorker =
  | { type: 'ndjson'; text: string }
  | { type: 'log'; text: string }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string };
