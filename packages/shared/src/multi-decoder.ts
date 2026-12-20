// SPDX-License-Identifier: GPL-3.0-or-later
export type GrantProtocol = 'p25p1' | 'p25p2' | 'dmr' | 'nxdn' | 'other';

export interface TypedGrant {
  id: string;
  site: string;
  freqHz: number;
  slot: 0 | 1 | null;
  protocol: GrantProtocol;
  kind: 'group' | 'private' | 'data' | 'other';
  tg: number;
  src: number | null;
  enc: boolean | null;
  emergency: boolean;
  update: boolean;
  atMs: number;
}

export interface VoiceCallEvent {
  lane: string;
  generation: number;
  callId: string;
  slot: 0 | 1 | null;
  state: 'start' | 'update' | 'end';
  tg: number | null;
  src: number | null;
  enc: boolean | null;
  /** For an encrypted call: the decoder applied a key to its frames. It says a key is applied, not that the audio is intelligible. */
  decryptable: boolean;
  /** The call's ALG ID and key id, identifiers only, for an encrypted call. */
  algid: number | null;
  kid: number | null;
  reason?: 'terminator' | 'timeout' | 'reset';
  atMs: number;
}

export interface TaggedPcmBlock {
  lane: string;
  generation: number;
  callId: string;
  slot: 0 | 1 | null;
  samples: Int16Array;
  /** 8 kHz capture-clock position for a complex ring; call-relative for other inputs. */
  samplePos: number;
}
