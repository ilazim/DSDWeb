// SPDX-License-Identifier: GPL-3.0-or-later
import type { GrantProtocol, TypedGrant } from '@dsdweb/shared';
export type { GrantProtocol, TypedGrant, VoiceCallEvent } from '@dsdweb/shared';

/** The tuner's sample rate and physical centre: the values `fitsSpan` is defined against. */
export interface LaneSpan {
  centerHz: number;
  rateHz: number;
}

export type BlockReason = 'lockout' | 'hold' | 'unlisted' | 'encrypted' | 'data' | 'missing-seed';
export type CallEndReason =
  | 'terminator'
  | 'timeout'
  | 'reset'
  | 'superseded'
  | 'policy'
  | 'encrypted'
  | 'outOfSpan'
  | 'site'
  | 'stopped';

/** What the UI sees for one lane. */
export interface LaneView {
  id: string;
  /** The carrier being decoded; null while the lane is idle. */
  carrierHz: number | null;
  generation: number;
  state: 'idle' | 'assigned' | 'active' | 'hangtime';
  /** The engine confirmed this generation is reset and may accept samples. */
  ready: boolean;
  calls: CallView[];
}

/** What the UI sees for one admitted call. */
export interface CallView {
  /** Stable scheduler token for the call. */
  callId: string;
  /** The voice decoder's token, once it has spoken about this call. */
  decoderCallId: string | null;
  site: string;
  freqHz: number;
  slot: 0 | 1 | null;
  protocol: GrantProtocol;
  kind: TypedGrant['kind'];
  tg: number;
  src: number | null;
  enc: boolean | null;
  emergency: boolean;
  lane: string;
  generation: number;
  state: 'assigned' | 'active' | 'ended';
  /** Admitted but not for local playback (mute-encrypted, unclassified encryption). */
  muted: boolean;
  record?: boolean;
  stream?: boolean;
  /**
   * The voice decoder applied a key to this call's frames. It says a key is applied, not that the audio is intelligible:
   * a wrong key decrypts to noise. False for a clear call and until the decoder has reported on the call.
   */
  decryptable: boolean;
  /** The call's ALG ID (0-255) and key id (0-65535) as the decoder reports them; identifiers only. */
  algid: number | null;
  kid: number | null;
  /** The selected list's priority for the talkgroup; 0 when unlisted. */
  priority: number;
  startedAtMs: number | null;
  assignedAtMs: number;
  lastGrantAtMs: number;
}

export type SchedulerEvent =
  | { type: 'assign'; lane: string; site: string; freqHz: number; protocol: GrantProtocol; generation: number; slotHint: 0 | 1 | null }
  | { type: 'release'; lane: string; generation: number }
  | { type: 'outOfSpan'; grant: TypedGrant }
  | { type: 'blocked'; grant: TypedGrant; reason: BlockReason }
  | { type: 'callStart'; call: CallView }
  | { type: 'callEnd'; call: CallView; reason: CallEndReason }
  | { type: 'lanes'; lanes: readonly LaneView[] };

export type SchedulerListener = (event: SchedulerEvent) => void;

export type PlaybackMode = 'priority' | 'mix';

/** The part of a call local playback needs. */
export interface AudibleCall {
  callId: string;
  priority: number;
  muted?: boolean;
  startedAtMs?: number | null;
}
