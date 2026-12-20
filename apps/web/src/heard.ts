// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiEventRow, ApiTelemetry, CallSlot, SystemIdentity } from '@dsdweb/shared';
import { systemTypeLabel, vendorLabel } from './system-labels';

export type EncryptionFlag = 'Clear' | 'Encrypted' | 'Mixed';

export interface HeardTalkgroup {
  id: number;
  alias: string;
  calls: number;
  clearCalls: number;
  encryptedCalls: number;
  /** Encryption algorithms and key ids the decoder named, never key material. */
  algorithms: number[];
  keyIds: number[];
  lastHeard: number;
}

export interface HeardRadio {
  id: number;
  alias: string;
  calls: number;
  lastHeard: number;
  talkgroups: number[];
}

export interface HeardSystem {
  key: string;
  protocol: string;
  family: number;
  type?: string;
  vendor?: string;
  nac?: number;
  wacn?: number;
  sysid?: number;
  rfss?: number;
  site?: number;
  colorCode?: number;
  net?: number;
  dmrSite?: number;
  sysCode?: number;
  ran?: number;
  siteText?: string;
  controlHz: number[];
  voiceHz: number[];
  firstHeard: number;
  lastHeard: number;
  talkgroups: Record<string, HeardTalkgroup>;
  radios: Record<string, HeardRadio>;
}

export type HeardBook = Record<string, HeardSystem>;
/** The calls in the last snapshot, so one transmission is counted once. */
export type HearSession = Record<string, string>;
export type HeardCalls = ApiTelemetry<'call'> & { slots: (CallSlot & { callId?: string })[] };

export interface HeardResult {
  book: HeardBook;
  keys: string[];
}

const empty = (): HeardBook => ({});

export const encryptionFlag = (talkgroup: HeardTalkgroup): EncryptionFlag =>
  talkgroup.encryptedCalls === 0 ? 'Clear' : talkgroup.clearCalls === 0 ? 'Encrypted' : 'Mixed';

export function systemLabel(system: HeardSystem) {
  const name = system.type || system.protocol || 'Unknown';
  const detail = system.family === 2
    ? system.nac != null ? `NAC 0x${system.nac.toString(16).toUpperCase().padStart(3, '0')}` : undefined
    : system.family === 1
      ? system.colorCode != null ? `CC ${system.colorCode}` : undefined
      : undefined;
  return detail ? `${name} · ${detail}` : name;
}

export function familyOf(protocol?: string) {
  const value = protocol?.trim() ?? '';
  if (/^(?:P25|X2)/i.test(value)) return 2;
  if (/^DMR/i.test(value)) return 1;
  if (/^NXDN/i.test(value)) return 3;
  return 0;
}

const protocolOf = (family: number) => family === 2 ? 'P25p1' : family === 1 ? 'DMR' : family === 3 ? 'NXDN' : '';

const identityParts = (identity?: SystemIdentity | null) => {
  const family = identity?.family ?? 0;
  return family === 1
    ? [identity?.dmr_net, identity?.dmr_site, identity?.dmr_t3_syscode, identity?.color_code]
    : family === 2
      ? [identity?.wacn, identity?.sysid, identity?.nac, identity?.rfss, identity?.site]
      : family === 3
        ? [identity?.ran, identity?.nxdn_sys, identity?.nxdn_site]
        : [];
};

const identifies = (identity?: SystemIdentity | null) => identityParts(identity).some((value) => value != null);

const codeValue = (system: HeardSystem) => system.family === 2 ? system.nac : system.family === 1 ? system.colorCode : system.ran;

/** A stable key for one system and site, from whatever identity the decoder has reported. */
export function systemKey(protocol: string | undefined, identity?: SystemIdentity | null, code?: { kind: number; value: number }) {
  const family = identity?.family || familyOf(protocol);
  const value = (part: number | null | undefined) => part == null ? '-' : part.toString();
  if (family === 2 && (identity?.wacn != null || identity?.sysid != null)) {
    return ['p25', ...identityParts(identity).map((part) => value(part))].join(':');
  }
  if (family === 1 && (identity?.dmr_net != null || identity?.dmr_site != null
    || identity?.dmr_t3_syscode != null || identity?.color_code != null)) {
    return ['dmr', ...identityParts(identity).map((part) => value(part))].join(':');
  }
  if (family === 2 && identity?.nac != null) return `p25:nac:${value(identity.nac)}`;
  if (family === 3 && identityParts(identity).some((part) => part != null)) {
    return ['nxdn', ...identityParts(identity).map((part) => value(part))].join(':');
  }
  if (code && code.value > 0) return `f${family}:${code.kind}:${code.value}`;
  return `f${family}`;
}

function resolveKey(book: HeardBook, protocol: string | undefined, identity: SystemIdentity | null | undefined,
  code: { kind: number; value: number } | undefined, current?: string) {
  const exact = systemKey(protocol, identity, code);
  if (book[exact]) return exact;
  const family = identity?.family || familyOf(protocol);
  if (code && code.value > 0) {
    const match = Object.values(book).find((system) => system.family === family && codeValue(system) === code.value);
    if (match) return match.key;
  }
  // A call can name a system before its identity is decoded; move that entry to the full key later.
  const identityCode = identity ? family === 2 ? identity.nac : family === 1 ? identity.color_code : family === 3 ? identity.ran : null : null;
  if (identityCode != null) {
    const partial = Object.values(book).find((system) => system.family === family && codeValue(system) === identityCode
      && system.site == null && system.dmrSite == null);
    if (partial) return partial.key;
  }
  if (current && book[current]?.family === family) return current;
  const same = Object.values(book).filter((system) => system.family === family);
  // One system of this protocol already heard: an identity-less report belongs to it.
  if (same.length === 1 && !identifies(identity)) return same[0].key;
  return exact;
}

const blank = (key: string, protocol: string | undefined, family: number, now: number): HeardSystem => ({
  key, protocol: protocol ?? '', family, controlHz: [], voiceHz: [], firstHeard: now, lastHeard: now,
  talkgroups: {}, radios: {},
});

const addFrequency = (known: number[], hz?: number | null) => (hz && hz > 0 && !known.includes(hz) ? [...known, hz].sort((a, b) => a - b) : known);

const addNumber = (known: number[], value?: number | null) => (value && value > 0 && !known.includes(value) ? [...known, value] : known);

const codeOfCall = (call: CallSlot) => {
  const kind = call.receive_kind;
  const value = call.receive_value;
  return value && value > 0 && (kind === 1 || kind === 2 || kind === 3) ? { kind, value } : undefined;
};

const codeOfEvent = (row: ApiEventRow) => {
  const value = row.access_code;
  const kind = row.access_code_kind;
  return value && value > 0 && (kind === 1 || kind === 2 || kind === 3) ? { kind, value } : undefined;
};

function touch(book: HeardBook, key: string, protocol: string | undefined, family: number, now: number) {
  return book[key] ?? blank(key, protocol, family, now);
}

const copy = (system: HeardSystem): HeardSystem => ({
  ...system, controlHz: [...system.controlHz], voiceHz: [...system.voiceHz], talkgroups: { ...system.talkgroups }, radios: { ...system.radios },
});

/** Fold a system and site identity report into the book. */
export function hearSystem(book: HeardBook, message: ApiTelemetry<'system'>, now: number, current?: string): HeardResult {
  const identity = message.identity;
  if (((message.synctype ?? 0) < 0 && !identity) || (!identifies(identity) && familyOf(message.protocol) === 0)) return { book, keys: [] };
  const next = { ...book };
  const protocol = message.protocol || (current ? book[current]?.protocol : '') || '';
  const family = identity?.family || familyOf(protocol);
  let key = resolveKey(next, protocol, identity, undefined, current);
  const changed = new Set<string>();
  const exact = systemKey(protocol, identity);
  if (identity && identifies(identity) && key !== exact) {
    const merged = book[key];
    delete next[key];
    changed.add(key);
    key = exact;
    if (merged) next[key] = { ...copy(merged), key };
  }
  const system = copy(touch(next, key, protocol, family, now));
  system.key = key;
  system.family = identity?.family || system.family;
  if (protocol) system.protocol = protocol;
  const type = systemTypeLabel(identity);
  if (type) system.type = type;
  const vendor = vendorLabel(identity?.dmr_vendor);
  if (vendor) system.vendor = vendor;
  if (identity?.nac != null) system.nac = identity.nac;
  if (identity?.wacn != null) system.wacn = identity.wacn;
  if (identity?.sysid != null) system.sysid = identity.sysid;
  if (identity?.rfss != null) system.rfss = identity.rfss;
  if (identity?.site != null) system.site = identity.site;
  if (identity?.color_code != null) system.colorCode = identity.color_code;
  if (identity?.dmr_net != null) system.net = identity.dmr_net;
  if (identity?.dmr_site != null) system.dmrSite = identity.dmr_site;
  if (identity?.dmr_t3_syscode != null) system.sysCode = identity.dmr_t3_syscode;
  if (identity?.site_text) system.siteText = identity.site_text;
  system.controlHz = addFrequency(system.controlHz, message.cc_freq_hz);
  system.voiceHz = addFrequency(system.voiceHz, message.vc_freq_hz);
  system.lastHeard = Math.max(system.lastHeard, now);
  next[key] = system;
  changed.add(key);
  return { book: next, keys: [...changed] };
}

/** Fold a call snapshot into the book, counting each active transmission once. */
export function hearCall(book: HeardBook, message: HeardCalls, now: number, session: HearSession, current?: string): HeardResult {
  const next = { ...book };
  const changed = new Set<string>();
  const active = new Set<string>();
  for (const call of message.slots) {
    if (call.state === 1) continue;
    const code = codeOfCall(call);
    const family = familyOf(call.protocol_label) || (code ? code.kind === 3 ? 2 : code.kind === 1 ? 1 : code.kind === 2 ? 3 : 0 : 0);
    if (!family) continue;
    const protocol = call.protocol_label || protocolOf(family);
    const key = resolveKey(next, protocol, undefined, code, current);
    const counted = call.state === 2 && Boolean(call.tg_id || call.src_id);
    const track = call.callId === undefined ? `slot:${call.slot}` : `span:${call.callId}`;
    const signature = call.callId ?? call.call_epoch ?? `${call.tg_id}:${call.src_id}`;
    const isNew = counted && session[track] !== signature;
    if (!counted && call.state !== 3) continue;
    if (!call.tg_id && !call.src_id) continue;
    const system = copy(touch(next, key, protocol, family, now));
    system.key = key;
    if (protocol) system.protocol = protocol;
    if (code) {
      if (system.family === 2) system.nac = code.value;
      else if (system.family === 1) system.colorCode = code.value;
      else if (system.family === 3) system.ran = code.value;
    }
    system.lastHeard = Math.max(system.lastHeard, now);
    system.voiceHz = addFrequency(system.voiceHz, call.frequency_hz);

    if (call.tg_id) {
      const tg = system.talkgroups[call.tg_id] ?? {
        id: call.tg_id, alias: '', calls: 0, clearCalls: 0, encryptedCalls: 0, algorithms: [], keyIds: [], lastHeard: now,
      };
      const talkgroup = { ...tg, algorithms: [...tg.algorithms], keyIds: [...tg.keyIds] };
      const alias = call.tg_label?.trim() || call.tg_text?.trim();
      if (alias) talkgroup.alias = alias;
      talkgroup.lastHeard = Math.max(talkgroup.lastHeard, now);
      if (isNew) {
        talkgroup.calls += 1;
        if (call.enc) talkgroup.encryptedCalls += 1; else talkgroup.clearCalls += 1;
        talkgroup.algorithms = addNumber(talkgroup.algorithms, call.algid);
        talkgroup.keyIds = addNumber(talkgroup.keyIds, call.kid);
      }
      system.talkgroups[call.tg_id] = talkgroup;
    }

    if (call.src_id) {
      const radio = system.radios[call.src_id] ?? { id: call.src_id, alias: '', calls: 0, lastHeard: now, talkgroups: [] };
      const entry = { ...radio, talkgroups: [...radio.talkgroups] };
      const alias = call.src_label?.trim() || call.src_text?.trim();
      if (alias) entry.alias = alias;
      entry.lastHeard = Math.max(entry.lastHeard, now);
      if (isNew) entry.calls += 1;
      if (call.tg_id && !entry.talkgroups.includes(call.tg_id)) entry.talkgroups.push(call.tg_id);
      system.radios[call.src_id] = entry;
    }

    if (counted) {
      active.add(track);
      session[track] = signature;
    }
    next[key] = system;
    changed.add(key);
  }
  for (const track of Object.keys(session)) if (!active.has(track)) delete session[track];
  return { book: next, keys: [...changed] };
}

/** Fold an event row into an existing system: aliases, site text and encryption details. */
export function hearEvent(book: HeardBook, row: ApiEventRow, now: number, current?: string): HeardResult {
  const family = row.site?.family || familyOf(row.sysid_string);
  const code = codeOfEvent(row);
  const key = resolveKey(book, protocolOf(family), undefined, code, current);
  const known = book[key];
  if (!known) return { book, keys: [] };
  const system = copy(known);
  if (row.site_text) system.siteText = row.site_text;
  if (row.alias?.trim() && row.source_id && system.radios[row.source_id]) {
    system.radios[row.source_id] = { ...system.radios[row.source_id], alias: row.alias.trim() };
  }
  if (row.target_id && system.talkgroups[row.target_id] && row.enc) {
    const talkgroup = system.talkgroups[row.target_id];
    system.talkgroups[row.target_id] = { ...talkgroup,
      algorithms: addNumber(talkgroup.algorithms, row.enc_alg), keyIds: addNumber(talkgroup.keyIds, row.enc_key) };
  }
  system.lastHeard = Math.max(system.lastHeard, now);
  return { book: { ...book, [key]: system }, keys: [key] };
}

export { empty as emptyHeard };
