// SPDX-License-Identifier: GPL-3.0-or-later
import type { VoiceMode } from './index';
import type { PcmRing } from './pcm-ring';

export type EngineInput =
  | { kind: 'wav'; data: Uint8Array }
  | { kind: 'iq'; data: Uint8Array; sidecar: string };

export type ToWorker =
  | { type: 'start'; moduleUrl: string; input: EngineInput; mode: VoiceMode; replayRate?: 'fast' | 'realtime';
      audioRing?: PcmRing; capturePcm?: boolean }
  | { type: 'ndjson'; text: string }
  | { type: 'decode' };

export type FromWorker =
  | { type: 'ndjson'; text: string }
  | { type: 'log'; text: string }
  | { type: 'pcm'; bytes: Uint8Array }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string };
