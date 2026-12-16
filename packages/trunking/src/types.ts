// SPDX-License-Identifier: GPL-3.0-or-later
// The scheduler owns these shapes until they move to `packages/shared` (multi-decoder contract).

export type GrantProtocol = 'p25p1' | 'p25p2' | 'dmr' | 'nxdn' | 'other';

/** One control-channel grant, already resolved to an RF carrier, slot and call. */
export interface TypedGrant {
  /** Unique per control-channel session. */
  id: string;
  /** Stable site key, e.g. "p25:BEE00:C7B:1:14" or "dmr:1:48:2130". */
  site: string;
  /** RF carrier of the voice channel. */
  freqHz: number;
  /** TDMA slot (DMR, P25 Phase 2); null for FDMA (P25 Phase 1, NXDN). */
  slot: 0 | 1 | null;
  protocol: GrantProtocol;
  kind: 'group' | 'private' | 'data' | 'other';
  /** Talkgroup (group) or target radio (private). */
  tg: number;
  src: number | null;
  /** null when unknown at grant time. */
  enc: boolean | null;
  emergency: boolean;
  /** Grant update / late entry rather than a new grant. */
  update: boolean;
  /** Host clock when the control decoder reported it. */
  atMs: number;
}

/** A voice decoder's report for one slot. */
export interface VoiceCallEvent {
  lane: string;
  generation: number;
  callId: string;
  slot: 0 | 1 | null;
  state: 'start' | 'update' | 'end';
  tg: number | null;
  src: number | null;
  enc: boolean | null;
  reason?: 'terminator' | 'timeout' | 'reset';
  atMs: number;
}

/** The tuner's sample rate and physical centre: the values `fitsSpan` is defined against. */
export interface LaneSpan {
  centerHz: number;
  rateHz: number;
}

export type BlockReason = 'lockout' | 'hold' | 'unlisted' | 'encrypted' | 'data';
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
  /** The selected list's priority for the talkgroup; 0 when unlisted. */
  priority: number;
  startedAtMs: number | null;
  assignedAtMs: number;
  lastGrantAtMs: number;
}

export type SchedulerEvent =
  | { type: 'assign'; lane: string; freqHz: number; protocol: GrantProtocol; generation: number; slotHint: 0 | 1 | null }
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
