// SPDX-License-Identifier: GPL-3.0-or-later
import type { BandwidthMode } from '@dsdweb/remote';

export interface AlertRules { talkgroups: number[]; emergency: boolean }
export interface AlertCall { slot: number; state?: number; tg_id?: number; tg_text?: string; emergency?: boolean | number }
export interface Alert { key: string; reason: 'talkgroup' | 'emergency'; label: string }

/** Parses "100, 2001 3000" into talkgroup numbers; anything that is not a number from 0 to 0xFFFFFF is ignored. */
export function parseTalkgroups(text: string): number[] {
  const ids = text.split(/[\s,;]+/).filter(Boolean).map(Number).filter((id) => Number.isInteger(id) && id >= 0 && id <= 0xffffff);
  return [...new Set(ids)].slice(0, 64);
}

/**
 * Which receiving calls raise an alert. A call alerts once when it starts (the `seen` set holds the keys of calls already alerted
 * and is pruned to the calls still on air), so a long call or a repeated frame makes one alert, not many.
 */
export function evaluateAlerts(rules: AlertRules, calls: readonly AlertCall[], seen: Set<string>, names: ReadonlyMap<number, string> = new Map()): Alert[] {
  const alerts: Alert[] = [];
  const active = new Set<string>();
  for (const call of calls) {
    if (call.state !== 2) continue;
    const tg = call.tg_id ?? 0;
    const key = `${call.slot}:${tg}`;
    active.add(key);
    if (seen.has(key)) continue;
    const reason = call.emergency && rules.emergency ? 'emergency' : tg && rules.talkgroups.includes(tg) ? 'talkgroup' : undefined;
    if (!reason) continue;
    seen.add(key);
    alerts.push({ key, reason, label: names.get(tg) ?? call.tg_text ?? `TG ${tg}` });
  }
  for (const key of seen) if (!active.has(key)) seen.delete(key);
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
