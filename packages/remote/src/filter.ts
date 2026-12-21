// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { callKind, callPolicy, callScope, callVisibility, revealsEncrypted, validTalkgroup, type CallIdentity } from './call-policy';
import { hasPermission, talkgroupLimit, type Permission, type Role } from './permissions';
import type { BandwidthMode, ReceiveSelection, Topic } from './protocol';

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Names that can carry decryption material. Matching fields are dropped at any depth, whatever the role,
 * including Owner and `audio.decrypted`. Keys never leave the host.
 */
const secretName = /key|secret|pass(word|phrase)|token|keystream|rc4|\badp\b|\baes\b|\bkid\b/i;

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (Array.isArray(value)) return value.slice(0, 256).map((item) => scrub(item, depth + 1));
  if (!isObject(value)) return value;
  const out: Obj = {};
  for (const [name, item] of Object.entries(value)) {
    if (!secretName.test(name)) out[name] = scrub(item, depth + 1);
  }
  return out;
}

function pick(source: Obj, allowed: ReadonlySet<string>): Obj {
  const out: Obj = {};
  for (const name of allowed) if (name in source) out[name] = source[name];
  return out;
}

const set = (...names: string[]) => new Set(names);
const envelopeFields = ['type', 'seq'];
const callFields = set(...envelopeFields);
const eventFields = set(...envelopeFields, 'update');

// Deny by default: a field the engine adds later stays on the host until it is listed here.
const fields = {
  status: set(...envelopeFields, 'synctype', 'message', 'available', 'protocol', 'tunable', 'trunking', 'trunk_tuned', 'cc_freq_hz', 'vc_freq_hz', 'inband'),
  system: set(...envelopeFields, 'protocol', 'synctype', 'trunking', 'vc_freq_hz', 'cc_freq_hz', 'center_freq_hz', 'inband', 'identity', 'p25_neighbors'),
  call: callFields,
  event: eventFields,
  metrics: set(...envelopeFields, 'available', 'snr_db', 'auto_ppm_enabled', 'auto_ppm_locked', 'auto_ppm_locked_ppm', 'decode_health'),
  quality: set(...envelopeFields, 'valid', 'cc_fec', 'voice_fec', 'rs', 'p1_voice', 'p2_voice'),
  positions: set('type', 'seq', 'pos_stream', 'pos_seq', 'protocol', 'flags', 'lat', 'lon', 'source_id', 'source_text', 'label', 'rx_time', 'sender_scope'),
} satisfies Record<Topic, ReadonlySet<string>>;

const slotFields = set('callId', 'slot', 'state', 'protocol_label', 'tg_id', 'src_id', 'kind', 'tg_text', 'src_text', 'src_label', 'enc', 'emergency',
  'receive_kind', 'receive_known', 'receive_value');
/** What a role with audio but no `live.view` learns about a call: enough to label the audio, nothing about the radios. */
const audioSlotFields = set('callId', 'slot', 'state', 'kind', 'tg_id', 'tg_text');
const eventRowFields = set('producer', 'ring', 'slot', 'push', 'category', 'source_id', 'target_id', 'src_str', 'tgt_str', 'event_time', 'access_code_kind',
  'access_code', 'sysid_string', 'site_text', 'alias', 'text', 'gps', 'pos', 'event');
const attributedEventFields = set('producer', 'ring', 'slot', 'push', 'category', 'source_id', 'target_id', 'event_time',
  'access_code_kind', 'access_code', 'sysid_string', 'site_text');

export type RadioNameLookup = (scope: string, id: number) => string | undefined;

export function remoteEventKey(row: unknown): string | undefined {
  if (!isObject(row) || typeof row.ring !== 'string' || typeof row.slot !== 'number' || typeof row.push !== 'number') return undefined;
  const key = JSON.stringify([typeof row.producer === 'string' ? row.producer : '', row.ring, row.slot, row.push]);
  return key.length <= 256 ? key : undefined;
}

function namedSource(row: Obj, source: Obj, idField: 'src_id' | 'source_id', lookup?: RadioNameLookup): Obj {
  const id = row[idField];
  const scope = source.radio_scope;
  const name = typeof scope === 'string' && typeof id === 'number' && id > 0 && lookup?.(scope, id);
  return name ? { ...row, src_label: name } : row;
}

const identity = (slot: Obj): CallIdentity => ({ tg_id: slot.tg_id as number, kind: callKind(slot.kind), enc: typeof slot.enc === 'boolean' ? slot.enc : null });
const wholeNumber = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

/**
 * Whether the host is delivering this encrypted call's audio to this client, so "decrypted" is true for it. It says a key is
 * applied to the call, not that the audio is intelligible: the decoder cannot tell a wrong key from the right one.
 * Everything else is false: no key (the host sets `decryptable` from the decoder's own verdict), a role without
 * `audio.listen` or `audio.decrypted`, a call outside the role's talkgroups, mutes or receive selection, and text mode.
 */
function decryptedFor(role: Role, slot: Obj, selection: ReceiveSelection | undefined, mode: BandwidthMode | undefined): boolean {
  return slot.decryptable === true && mode !== 'text' && hasPermission(role, 'audio.listen') && hasPermission(role, 'audio.decrypted')
    && validTalkgroup(slot.tg_id) && callPolicy(role, selection, true)({ ...identity(slot), enc: true });
}

/** The encrypted calls on the air that are inside what this role and selection permit, and how many of them the client gets audio for. */
function encryptionCounts(role: Role, slots: unknown, selection: ReceiveSelection | undefined, mode: BandwidthMode | undefined) {
  const inScope = callScope(role, selection, !hasPermission(role, 'live.view'));
  let encrypted = 0;
  let decrypted = 0;
  if (Array.isArray(slots)) {
    for (const slot of slots.filter(isObject)) {
      if (slot.state !== 2 || slot.enc !== true || !validTalkgroup(slot.tg_id) || !inScope(identity(slot))) continue;
      encrypted++;
      if (decryptedFor(role, slot, selection, mode)) decrypted++;
    }
  }
  return { encrypted, decrypted };
}

function filterSlots(role: Role, slots: unknown, allowed: ReadonlySet<string>, lookup?: RadioNameLookup, selection?: ReceiveSelection,
  mode?: BandwidthMode): Obj[] {
  if (!Array.isArray(slots)) return [];
  const live = hasPermission(role, 'live.view');
  const visible = callVisibility(role, selection, !live);
  const metadata = live && hasPermission(role, 'live.encryption');
  return slots.filter(isObject)
    .filter((slot) => slot.state !== 1 && validTalkgroup(slot.tg_id) && visible(identity(slot)))
    .map((slot) => {
      const out = namedSource(scrub(pick(slot, allowed)) as Obj, slot, 'src_id', lookup);
      if (out.callId === undefined && typeof slot.call_epoch === 'string') out.callId = `legacy:${slot.slot}:${slot.call_epoch}`;
      if (slot.enc === true) {
        out.enc = true;
        out.decrypted = decryptedFor(role, slot, selection, mode);
        // The decoder's own names for these two would be dropped by `scrub` (it matches the key id), and they are validated
        // whole numbers, not key material. They go only to holders of Encryption metadata, with call details.
        if (metadata && wholeNumber(slot.algid, 255)) out.enc_alg = slot.algid;
        if (metadata && wholeNumber(slot.kid, 65535)) out.enc_kid = slot.kid;
      }
      return out;
    });
}

/**
 * `liveFrame` is set for rows pushed live. An encrypted row names its talkgroup, radios and aliases, so on the live stream it
 * also needs Encryption metadata: `audio.decrypted` lets a role hear the call, not learn who is on it. History rows keep their
 * earlier rule (`audio.decrypted`), which this change does not touch.
 */
function filterEventRow(role: Role, source: Obj, lookup?: RadioNameLookup, selection?: ReceiveSelection, liveFrame = false): Obj | undefined {
  const scoped = selection?.kind === 'only' || Boolean(talkgroupLimit(role));
  // Control and data rows can describe several calls, even when they carry a single numeric target.
  const voice = source.category === 2;
  if (scoped && (!voice || source.gi !== 0)) return undefined;
  if (scoped && (source.crc_invalid === 1 || source.crc_invalid === true)) return undefined;
  const enc = source.enc === true || source.enc === 1 ? true : source.enc === false || source.enc === 0 ? false : null;
  if (liveFrame && enc && !revealsEncrypted(role)) return undefined;
  if (voice) {
    if (!validTalkgroup(source.target_id) || !callPolicy(role, selection)({ tg_id: source.target_id,
      kind: source.gi === 0 ? 'group' : source.gi === 1 ? 'private' : 'other', enc })) return undefined;
  } else if ((enc && !hasPermission(role, 'audio.decrypted')) || (source.gi === 1 && enc === null)) return undefined;
  return namedSource(scrub(pick(source, scoped ? attributedEventFields : eventRowFields)) as Obj, source, 'source_id', lookup);
}

function allowedTarget(limit: ReadonlySet<number> | undefined, target: unknown) {
  return !limit || (typeof target === 'number' && limit.has(target));
}

/**
 * Decides what part of a telemetry frame may leave the host for a role. Returns undefined when nothing may.
 * Pure: the input is not modified.
 */
export function filterFrame(role: Role, topic: string, data: unknown, radioName?: RadioNameLookup, selection?: ReceiveSelection,
  mode?: BandwidthMode): Obj | undefined {
  if (!isObject(data) || !Object.hasOwn(fields, topic)) return undefined;
  const live = hasPermission(role, 'live.view');
  const allowed = fields[topic as Topic];
  const scoped = selection?.kind === 'only' || Boolean(talkgroupLimit(role));
  switch (topic as Topic) {
    case 'call': {
      if (!live && !hasPermission(role, 'audio.listen')) return undefined;
      // `encrypted` and `decrypted` are counts of encrypted calls on the air inside this client's scope, with no identity in them.
      // They are computed here, never copied from the engine frame, and omitted when nothing encrypted is on the air.
      const counts = encryptionCounts(role, data.slots, selection, mode);
      return { ...pick(data, callFields), slots: filterSlots(role, data.slots, live ? slotFields : audioSlotFields, live ? radioName : undefined, selection, mode),
        ...(counts.encrypted > 0 && counts) };
    }
    case 'event': {
      if (!live || !isObject(data.row)) return undefined;
      const row = filterEventRow(role, data.row, radioName, selection, true);
      return row ? { ...pick(data, eventFields), row } : undefined;
    }
    case 'positions':
      // A position carries no talkgroup, so a talkgroup-limited role gets none.
      if (scoped) return undefined;
      break;
  }
  if (!live) return undefined;
  const clean = scrub(pick(data, allowed)) as Obj;
  // The voice channel being followed says where an encrypted call is, so it needs both: to hear it and to be told about it.
  if (scoped || !hasPermission(role, 'audio.decrypted') || !revealsEncrypted(role)) {
    delete clean.vc_freq_hz;
    delete clean.trunk_tuned;
  }
  if (scoped) delete clean.message;
  return clean;
}

export const mayReceiveSpectrum = (role: Role) => hasPermission(role, 'live.spectrum');

export function filterHistoryItem(role: Role, kind: 'events' | 'recordings', item: unknown, radioName?: RadioNameLookup, selection?: ReceiveSelection): Obj | undefined {
  if (!isObject(item)) return undefined;
  if (kind === 'events') {
    if (!hasPermission(role, 'history.events')) return undefined;
    return filterEventRow(role, item, radioName, selection);
  }
  if (!hasPermission(role, 'history.recordings')) return undefined;
  if (item.enc === true && !hasPermission(role, 'audio.decrypted')) return undefined;
  if (typeof item.tg_id === 'number' && role.mutedTalkgroups?.includes(item.tg_id)) return undefined;
  const entry = pick(item, set('id', 'start', 'durationMs', 'tg_id', 'src_id', 'tg_text', 'src_text', 'protocol_label', 'enc', 'bytes'));
  return allowedTarget(talkgroupLimit(role), entry.tg_id) ? scrub(entry) as Obj : undefined;
}

const bit = z.union([z.literal(0), z.literal(1)]);
const value = <T extends z.ZodType>(schema: T) => z.strictObject({ value: schema });
const csv = z.strictObject({ csv: z.string().min(1).max(64 * 1024) });
const slot = z.strictObject({ value: bit, talkgroup: z.number().int().min(1).max(0xffffff).optional() });
const none = z.strictObject({}).or(z.undefined());
const hz = z.number().int().min(1).max(6_000_000_000);

interface CommandRule { permission: Permission; params: z.ZodType }

/** Every command a client may request and the permission it needs. A command not listed here is refused. */
const commands: Record<string, CommandRule> = {
  rtl_set_freq: { permission: 'control.tune', params: value(hz) },
  manual_tune: { permission: 'control.tune', params: value(hz) },
  rtl_set_gain: { permission: 'control.tune', params: value(z.number().int().min(0).max(49)) },
  rtl_set_ppm: { permission: 'control.tune', params: value(z.number().int().min(-300).max(300)) },
  rtl_set_auto_ppm: { permission: 'control.tune', params: value(bit) },
  trunk_set: { permission: 'control.trunking', params: value(bit) },
  tg_hold_set: { permission: 'control.trunking', params: value(z.number().int().min(0).max(0xffffff)) },
  skip_slot: { permission: 'control.trunking', params: slot },
  lockout_slot: { permission: 'control.trunking', params: slot },
  import_group_list: { permission: 'control.lists', params: csv },
  import_channel_map: { permission: 'control.lists', params: csv },
  import_group_list_clear: { permission: 'control.lists', params: none },
  import_channel_map_clear: { permission: 'control.lists', params: none },
  all_mutes_toggle: { permission: 'control.session', params: none },
  quit: { permission: 'control.session', params: none },
  'session.start': { permission: 'control.session', params: none },
  'session.set_mode': { permission: 'control.session', params: z.strictObject({ mode: z.string().regex(/^[a-z0-9-]{1,32}$/), idleOnly: z.literal(true).optional() }) },
  'session.set_simultaneous': { permission: 'control.session', params: z.strictObject({ enabled: z.boolean() }) },
  // Reads of live state need `live.view`; `get` is limited to the topics the live filter already covers.
  get: { permission: 'live.view', params: z.strictObject({ what: z.enum(['status', 'call', 'system', 'metrics', 'quality']) }) },
};

export type CommandDecision =
  | { allowed: true; permission: Permission; params: Obj | undefined }
  | { allowed: false; reason: 'unknown_command' | 'denied' | 'invalid_params'; permission?: Permission };

/** Whether a role may run a command with these params. Params that pass are returned in their validated form. */
export function decideCommand(role: Role, command: string, params: unknown): CommandDecision {
  const rule = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!rule) return { allowed: false, reason: 'unknown_command' };
  if (!hasPermission(role, rule.permission)) return { allowed: false, reason: 'denied', permission: rule.permission };
  const parsed = rule.params.safeParse(params);
  if (!parsed.success) return { allowed: false, reason: 'invalid_params', permission: rule.permission };
  return { allowed: true, permission: rule.permission, params: parsed.data as Obj | undefined };
}

/** The reply of a `get` is filtered like the matching live topic. */
export function filterGetResult(role: Role, result: unknown, radioName?: RadioNameLookup, selection?: ReceiveSelection, expectedTopic?: unknown,
  mode?: BandwidthMode): unknown {
  if (!isObject(result) || typeof result.what !== 'string') return undefined;
  if (expectedTopic !== undefined && expectedTopic !== result.what) return undefined;
  const data = filterFrame(role, result.what, result.data, radioName, selection, mode);
  return data ? { what: result.what, data } : undefined;
}
