// SPDX-License-Identifier: GPL-3.0-or-later
// Protocol v1, from third_party/dsd-neo/docs/api.md.
import type { TypedGrant } from './multi-decoder';

export type ApiTopic = 'call' | 'event' | 'system' | 'metrics' | 'quality' | 'status' | 'result' | 'positions' | 'grant';

export interface ApiWelcome {
  type: 'welcome';
  protocol: 1;
  auth_required: boolean;
  topics: ApiTopic[];
  commands: number;
  max_line: number;
}

export interface CallSlot {
  slot: number;
  state: 1 | 2 | 3;
  protocol_label: string;
  tg_id: number;
  src_id: number;
  kind?: number;
  tg_text?: string;
  tg_label?: string;
  name?: string;
  src_text?: string;
  src_label?: string;
  /** Decoder-side lookup scope; never forwarded to remote clients. */
  radio_scope?: string;
  call_epoch?: string;
  enc?: boolean;
  /** Host-set, never from the decoder's call topic: the host is delivering this call's decrypted audio (a key is applied). */
  decryptable?: boolean;
  algid?: number;
  kid?: number;
  frequency_hz?: number;
  emergency?: boolean;
  receive_kind?: number;
  receive_known?: boolean;
  receive_value?: number;
}

export interface ApiEventRow {
  ring: string;
  slot: number;
  push: number;
  category: number;
  source_id: number;
  radio_scope?: string;
  src_label?: string;
  target_id: number;
  src_str: string;
  tgt_str: string;
  event_time: number;
  access_code_kind?: number;
  access_code?: number;
  sysid_string: string;
  site_text: string;
  alias: string;
  text: string;
  gps: string;
  enc?: number;
  enc_alg?: number;
  enc_key?: number;
  mi?: string;
  pos?: { lat: number; lon: number };
  site?: { family?: number; dmr_t3_model?: number; dmr_brand?: string };
  event: string;
  internal: string;
}

type Fec = { valid: boolean; ok: number; err: number; ok_pct: number };
type VoiceErrors = { valid: boolean; errs_per_frame: number; samples: number };

export interface RadioPosition {
  type: 'position'; seq: number; pos_stream: string; pos_seq: number;
  protocol: number; flags: number; lat: number; lon: number;
  source_id: number; source_text: string; label: string; rx_time: number;
  sender_scope?: { kind: number; a?: number; b?: number };
}

/** Site identity received on the carrier; a part no checked message carried is null. */
export interface SystemIdentity {
  family: number;
  system_type: 'p25_trunked' | 'dmr_tier3' | 'dmr_capacity_plus' | 'dmr_connect_plus' | 'dmr_xpt' | 'nxdn_trunked' | null;
  nac?: number | null; wacn?: number | null; sysid?: number | null; rfss?: number | null; site?: number | null;
  color_code?: number | null; dmr_net?: number | null; dmr_site?: number | null; dmr_t3_syscode?: number | null;
  dmr_brand?: string | null; dmr_vendor?: number | null; dmr_t3_model?: number | null; capacity_max?: boolean | null;
  site_text?: string;
  ran?: number | null; nxdn_sys?: number | null; nxdn_site?: number | null;
}

/** In-band trunk following (`--rtl-inband`): what the last trunk tune did and the capture span the mixer follows inside. */
export interface InbandStatus {
  mode: 'none' | 'in_band' | 'retuned';
  follows: number; hw_retunes: number;
  span_center_hz: number; span_rate_hz: number; listen_hz: number;
}

export interface ApiTelemetryByTopic {
  call: { type: 'call'; seq: number; slots: CallSlot[] };
  system: {
    type: 'system'; seq: number; protocol?: string; synctype: number; trunking?: boolean;
    vc_freq_hz?: number; cc_freq_hz?: number; center_freq_hz?: number; inband?: InbandStatus | null;
    identity?: SystemIdentity;
    p25_neighbors?: { freq_hz: number; wacn: number | null; sysid: number; rfss: number; site: number; current_cc: boolean }[];
  };
  status: { type: 'status'; seq: number; synctype: number; message: { text: string; expires: number } | null }
    & ({ available: false } | { available: true; protocol: string; tunable: boolean;
        trunking?: boolean; trunk_tuned?: boolean; cc_freq_hz?: number; vc_freq_hz?: number; inband?: InbandStatus | null });
  event: { type: 'event'; seq: number; update: boolean; row: ApiEventRow };
  grant: { type: 'grant'; grant: TypedGrant };
  metrics: { type: 'metrics'; seq: number; available?: boolean; snr_db?: number | null;
    auto_ppm_enabled?: boolean; auto_ppm_locked?: boolean; auto_ppm_locked_ppm?: number | null;
    decode_health?: { p25p1_fec_ok: number; p25p1_fec_err: number; p25p2_facch_ok: number; p25p2_facch_err: number;
      p25p2_sacch_ok: number; p25p2_sacch_err: number; p25p2_voice_err: number } };
  quality: { type: 'quality'; seq: number; valid?: boolean; cc_fec?: Fec; voice_fec?: Fec; rs?: Fec;
    p1_voice?: VoiceErrors; p2_voice?: VoiceErrors[] };
  result: { type: 'result'; command: string; sequence: number; ok: boolean }
    | { type: 'result_gap'; command: string; missed: number };
  positions: RadioPosition;
}

export type ApiTelemetry<T extends ApiTopic = ApiTopic> = ApiTelemetryByTopic[T];
export type ApiParams = Record<string, unknown>;

export interface ApiCommandCatalogEntry {
  name: string;
  id: number;
  params: string;
}

export interface ApiCommands {
  trunk_set: QueuedCommand<{ value: 0 | 1 }>;
  all_mutes_toggle: QueuedCommand<undefined>;
  tg_hold_set: QueuedCommand<{ value: number }>;
  rtl_set_auto_ppm: QueuedCommand<{ value: 0 | 1 }>;
  skip_slot: QueuedCommand<{ value: 0 | 1 }>;
  lockout_slot: QueuedCommand<{ value: 0 | 1 }>;
  import_group_list: QueuedCommand<{ value: string } | { csv: string }>;
  import_channel_map: ApiCommands['import_group_list'];
  import_group_list_clear: QueuedCommand<undefined>;
  import_channel_map_clear: QueuedCommand<undefined>;
  hello: { params: undefined; result: { protocol: 1; authenticated: boolean } };
  ping: ApiCommands['hello'];
  subscribe: { params: { topics: (ApiTopic | 'all')[] }; result: { topics: ApiTopic[] } };
  unsubscribe: ApiCommands['subscribe'];
  get: {
    params: { what?: 'status' | 'snapshot' | 'call' | 'system' | 'metrics' | 'quality' }
      | { what: 'scan_avoids'; offset?: number | string; limit?: number | string }
      | { what: 'scan_list_results'; after?: number | string; limit?: number | string } | undefined;
    result: { what: string; data: unknown };
  };
  list_commands: { params: undefined; result: { commands: ApiCommandCatalogEntry[] } };
  quit: { params: undefined; result: { cmd: 'quit'; status: 'queued' | 'coalesced' } };
}

type QueuedCommand<Params> = { params: Params; result: { cmd: string; status: 'queued' | 'coalesced' } };

type CommandParams<Name extends string> = Name extends keyof ApiCommands ? ApiCommands[Name]['params'] : ApiParams | undefined;
type CommandResult<Name extends string> = Name extends keyof ApiCommands ? ApiCommands[Name]['result'] : ApiParams;

export type ApiResponse<Name extends string = string> =
  | ({ id: number; ok: true } & CommandResult<Name>)
  | { id: number; ok: false; cmd?: string; error: { code: string; message: string } };

export type ApiCommand = <Name extends string>(
  name: Name,
  ...args: undefined extends CommandParams<NoInfer<Name>>
    ? [params?: CommandParams<NoInfer<Name>>]
    : [params: CommandParams<NoInfer<Name>>]
) => Promise<ApiResponse<Name>>;
