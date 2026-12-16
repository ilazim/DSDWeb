// SPDX-License-Identifier: GPL-3.0-or-later
import type { VoiceMode } from './index';
import type { PcmRing } from './pcm-ring';
import type { DecodePolicy } from './policy-args';
import type { ComplexRing } from './complex-ring';
import type { BridgeSource, BridgeSourceOptions, InputRing, LiveAudioSource, RadioKey, RtlSdrSource, RtlSdrSettings, TaggedPcmBlock, VoiceCallEvent } from '@dsdweb/shared';

export type EngineInput =
  | { kind: 'wav'; data: Uint8Array }
  | { kind: 'iq'; data: Uint8Array; sidecar: string }
  | { kind: 'complex-ring'; lane: string; modulation?: 'c4fm' | 'cqpsk' }
  | LiveAudioSource | RtlSdrSource | BridgeSource;

export type WorkerInput = Exclude<EngineInput, LiveAudioSource | RtlSdrSource | BridgeSource>
  | { kind: 'microphone' } | { kind: 'rtl-sdr'; settings: RtlSdrSettings }
  | { kind: 'bridge'; options: BridgeSourceOptions };

export type ToWorker =
  | { type: 'start'; moduleUrl: string; input: WorkerInput; mode: VoiceMode; replayRate?: 'fast' | 'realtime';
      modulation?: 'c4fm' | 'cqpsk';
      audioRing?: PcmRing; capturePcm?: boolean; visualBuffer?: SharedArrayBuffer; visuals?: boolean;
      keys?: readonly RadioKey[]; policy?: DecodePolicy; taggedPcm?: boolean;
      channelMapCsv?: string; p25BandPlanCsv?: string; hangtimeSeconds?: number }
  | { type: 'visuals'; enabled: boolean }
  | { type: 'ndjson'; text: string }
  | { type: 'input-ready' }
  | { type: 'decode' };

export type FromWorker =
  | ({ type: 'input-ring' } & InputRing)
  | ({ type: 'complex-ring' } & ComplexRing)
  | { type: 'tagged-pcm'; block: TaggedPcmBlock }
  | { type: 'voice-call'; event: VoiceCallEvent }
  | { type: 'ndjson'; text: string }
  | { type: 'log'; text: string }
  | { type: 'pcm'; bytes: Uint8Array }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string };
