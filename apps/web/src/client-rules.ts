// SPDX-License-Identifier: GPL-3.0-or-later
import type { BandwidthMode } from '@dsdweb/remote';

export interface AlertRules { talkgroups: number[]; radios: number[]; keywords: string[]; emergency: boolean }
export interface AlertCall { slot: number; state?: number; tg_id?: number; tg_text?: string; src_id?: number; src_text?: string; src_label?: string; emergency?: boolean | number }
export interface AlertEvent { ring?: string | number; slot?: number; push?: string | number; source_id?: number; target_id?: number; event_time?: number; text?: string; event?: string; src_str?: string; tgt_str?: string; alias?: string }
export interface Alert { key: string; reason: 'talkgroup' | 'emergency' | 'radio' | 'keyword'; label: string; radioId?: number; keyword?: string }

export const defaultRules = (): AlertRules => ({ talkgroups: [], radios: [], keywords: [], emergency: true });

const maxIds = 64;
const maxKeywords = 32;

function parseIds(text: string, max: number, positive: boolean): number[] {
  const ids = text.split(/[\s,;]+/).filter(Boolean).map(Number)
    .filter((id) => Number.isInteger(id) && (positive ? id > 0 : id >= 0) && id <= max);
  return [...new Set(ids)].slice(0, maxIds);
}

/** Parses "100, 2001 3000" into talkgroup numbers; anything that is not a number from 0 to 0xFFFFFF is ignored. */
export function parseTalkgroups(text: string): number[] { return parseIds(text, 0xffffff, false); }

/** Parses "1234, 5678" into radio IDs; anything that is not a positive number up to 0xFFFFFFFF is ignored. */
export function parseRadioIds(text: string): number[] { return parseIds(text, 0xffffffff, true); }

/** Parses "mayday, help me; alarm" into trimmed phrases, deduplicated case-insensitively. */
export function parseKeywords(text: string): string[] {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of text.split(/[,;]+/)) {
    const keyword = part.trim().replace(/\s+/g, ' ').slice(0, 64);
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    keywords.push(keyword);
    if (keywords.length >= maxKeywords) break;
  }
  return keywords;
}

function sanitizeIds(value: unknown, max: number, positive: boolean): number[] {
  if (!Array.isArray(value)) return [];
  const ids = value.map((item) => typeof item === 'string' ? Number(item) : item)
    .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && (positive ? id > 0 : id >= 0) && id <= max);
  return [...new Set(ids)].slice(0, maxIds);
}

/**
 * Saved rules from any build, as a complete rule set. Builds before radio and keyword alerts saved only
 * talkgroups and emergency; the missing fields default to empty, and anything mistyped is dropped.
 */
export function normalizeRules(value: unknown): AlertRules {
  const saved = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    talkgroups: sanitizeIds(saved.talkgroups, 0xffffff, false),
    radios: sanitizeIds(saved.radios, 0xffffffff, true),
    keywords: Array.isArray(saved.keywords) ? parseKeywords(saved.keywords.filter((keyword): keyword is string => typeof keyword === 'string').join(',')) : [],
    emergency: saved.emergency !== false,
  };
}

function findKeyword(keywords: readonly unknown[], fields: readonly (string | undefined)[]): string | undefined {
  for (const value of keywords) {
    if (typeof value !== 'string') continue;
    const keyword = value.trim().replace(/\s+/g, ' ');
    if (!keyword) continue;
    const needle = keyword.toLowerCase();
    if (fields.some((field) => field?.toLowerCase().includes(needle))) return keyword;
  }
  return undefined;
}

/**
 * Which receiving calls raise an alert. A call alerts once when it starts (the `seen` set holds the keys of calls already alerted
 * and is pruned to the calls still on air), so a long call or a repeated frame makes one alert, not many. One call makes at most
 * one alert, so a call matching several rules reports the most specific reason. With `replay`, matches are only recorded in `seen`:
 * the snapshot a host sends on connect describes calls already in progress and must not alert for them.
 */
export function evaluateAlerts(rules: AlertRules, calls: readonly AlertCall[], seen: Set<string>, names: ReadonlyMap<number, string> = new Map(), options: { replay?: boolean } = {}): Alert[] {
  const alerts: Alert[] = [];
  const active = new Set<string>();
  const talkgroups = Array.isArray(rules.talkgroups) ? rules.talkgroups : [];
  const radios = Array.isArray(rules.radios) ? rules.radios : [];
  const keywords = Array.isArray(rules.keywords) ? rules.keywords : [];
  for (const call of calls) {
    if (call.state !== 2) continue;
    const tg = call.tg_id ?? 0;
    const key = `${call.slot}:${tg}`;
    active.add(key);
    if (seen.has(key)) continue;
    const radioId = call.src_id && radios.includes(call.src_id) ? call.src_id : undefined;
    const keyword = findKeyword(keywords, [names.get(tg), call.tg_text, call.src_text, call.src_label]);
    const emergency = Boolean(call.emergency && rules.emergency);
    const talkgroup = Boolean(tg && talkgroups.includes(tg));
    if (!emergency && !radioId && !talkgroup && !keyword) continue;
    seen.add(key);
    if (options.replay) continue;
    const tgLabel = names.get(tg) ?? call.tg_text ?? `TG ${tg}`;
    if (emergency) alerts.push({ key, reason: 'emergency', label: tgLabel });
    else if (radioId) {
      const radioLabel = call.src_label || call.src_text || `Radio ${radioId}`;
      const label = tg && radioLabel !== tgLabel ? `${radioLabel} (${tgLabel})` : radioLabel;
      alerts.push({ key, reason: 'radio', label, radioId, ...(keyword ? { keyword } : {}) });
    } else if (talkgroup) alerts.push({ key, reason: 'talkgroup', label: tgLabel });
    else if (keyword) alerts.push({ key, reason: 'keyword', label: tg ? tgLabel : call.src_label || call.src_text || tgLabel, keyword });
  }
  for (const key of seen) if (!active.has(key)) seen.delete(key);
  return alerts;
}

const maxAlertedEvents = 1000;

/** The identity a host gives an event row; updates to the row keep it, so it is the deduplication key. */
export function eventAlertKey(row: AlertEvent): string {
  return row.ring !== undefined && row.push !== undefined
    ? `${row.ring}:${row.slot ?? 0}:${row.push}`
    : `${row.event_time ?? ''}:${row.slot ?? 0}:${row.source_id ?? ''}:${row.target_id ?? ''}:${row.event ?? ''}`;
}

/**
 * Which live events raise an alert: a watched radio (the row's source) or a watched keyword in the row's text.
 * An event alerts once, however often the host repeats or updates its row (`seen` holds the alerted rows, oldest first);
 * a row that matches nothing yet is not recorded, so a later update carrying the keyword still alerts. With `replay`,
 * matches are only recorded: replayed rows must not alert. Only ever call this for live frames a role receives,
 * never for history pages, which are the past arriving late.
 */
export function evaluateEventAlerts(rules: AlertRules, events: readonly AlertEvent[], seen: Set<string>, options: { replay?: boolean } = {}): Alert[] {
  const alerts: Alert[] = [];
  const radios = Array.isArray(rules.radios) ? rules.radios : [];
  const keywords = Array.isArray(rules.keywords) ? rules.keywords : [];
  for (const row of events) {
    if (!row || typeof row !== 'object') continue;
    const key = eventAlertKey(row);
    if (seen.has(key)) continue;
    const radioId = row.source_id && radios.includes(row.source_id) ? row.source_id : undefined;
    const keyword = findKeyword(keywords, [row.text, row.event, row.src_str, row.tgt_str, row.alias]);
    if (!radioId && !keyword) continue;
    seen.add(key);
    while (seen.size > maxAlertedEvents) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
    if (options.replay) continue;
    const label = [row.text?.trim(), row.event, row.src_str, row.tgt_str]
      .filter((part): part is string => Boolean(part)).join(' · ').slice(0, 240) || (radioId ? `Radio ${radioId}` : 'Event');
    alerts.push({
      key,
      reason: keyword ? 'keyword' : 'radio',
      label,
      ...(radioId ? { radioId } : {}),
      ...(keyword ? { keyword } : {}),
    });
  }
  return alerts;
}

/** What the client console shows in each bandwidth mode. The host already stops sending the rest; this only hides empty sections. */
export function modeView(mode: BandwidthMode, permissions: readonly string[]) {
  const has = (permission: string) => permissions.includes(permission);
  const audio = mode !== 'text' && has('audio.listen');
  return {
    live: mode !== 'audio' && has('live.view'),
    metrics: mode === 'full' && has('live.view'),
    spectrum: mode === 'full' && has('live.spectrum'),
    audio,
    history: has('history.events'),
    record: has('audio.record') && audio,
  };
}
