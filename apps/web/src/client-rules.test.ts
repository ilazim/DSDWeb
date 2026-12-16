// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import {
  evaluateAlerts, evaluateEventAlerts, modeView, normalizeRules, parseKeywords, parseRadioIds, parseTalkgroups,
  type AlertRules,
} from './client-rules';

const rules: AlertRules = { talkgroups: [100], radios: [1234], keywords: ['mayday'], emergency: true };
const on = (slot: number, tg: number, extra = {}) => ({ slot, state: 2, tg_id: tg, tg_text: `TG ${tg}`, ...extra });
const event = (extra = {}) => ({
  ring: 'main', slot: 0, push: 1, source_id: 55, target_id: 100, event: 'Voice call', text: '', ...extra,
});

describe('alert rules', () => {
  test('parses talkgroup lists and ignores bad entries', () => {
    expect(parseTalkgroups('100, 200;300 x -4 1.5 99999999 100')).toEqual([100, 200, 300]);
    expect(parseTalkgroups('')).toEqual([]);
  });

  test('parses radio ID lists and ignores bad entries', () => {
    expect(parseRadioIds('1234, 5678;1234 x 0 -9 1.5 4294967296')).toEqual([1234, 5678]);
    expect(parseRadioIds('')).toEqual([]);
  });

  test('parses keyword lists, keeping phrases and deduplicating case-insensitively', () => {
    expect(parseKeywords(' mayday, Help me ; MAYDAY, alarm, ,')).toEqual(['mayday', 'Help me', 'alarm']);
    expect(parseKeywords(' ')).toEqual([]);
  });

  test('saved rules from older builds keep talkgroups and emergency, and gain empty radios and keywords', () => {
    expect(normalizeRules({ talkgroups: [100, '200', -1, 1.5], emergency: false })).toEqual({
      talkgroups: [100, 200], radios: [], keywords: [], emergency: false,
    });
    expect(normalizeRules({ talkgroups: [100], radios: [1234, 0], keywords: [' Alarm ', 7], emergency: true })).toEqual({
      talkgroups: [100], radios: [1234], keywords: ['Alarm'], emergency: true,
    });
    expect(normalizeRules(null)).toEqual({ talkgroups: [], radios: [], keywords: [], emergency: true });
    expect(normalizeRules('nonsense')).toEqual({ talkgroups: [], radios: [], keywords: [], emergency: true });
  });

  test('rules without the new fields, as an older build in memory would see them, still evaluate', () => {
    const old = { talkgroups: [100], emergency: true } as unknown as AlertRules;
    expect(evaluateAlerts(old, [on(0, 100, { src_id: 1234 })], new Set()).map((a) => a.reason)).toEqual(['talkgroup']);
    expect(evaluateEventAlerts(old, [event({ source_id: 1234, text: 'mayday' })], new Set())).toEqual([]);
  });

  test('a chosen talkgroup alerts once per call, and again after the call ends', () => {
    const seen = new Set<string>();
    expect(evaluateAlerts(rules, [on(0, 100)], seen).map((a) => a.reason)).toEqual(['talkgroup']);
    expect(evaluateAlerts(rules, [on(0, 100)], seen)).toEqual([]);
    expect(evaluateAlerts(rules, [{ slot: 0, state: 3, tg_id: 100 }], seen)).toEqual([]);
    expect(evaluateAlerts(rules, [on(0, 100)], seen)).toHaveLength(1);
  });

  test('other talkgroups and idle slots do not alert', () => {
    expect(evaluateAlerts(rules, [on(0, 200), { slot: 1, state: 3, tg_id: 100 }], new Set())).toEqual([]);
  });

  test('an emergency flag alerts on any talkgroup unless the rule is off, and uses the shared name', () => {
    const names = new Map([[300, 'Dispatch']]);
    expect(evaluateAlerts(rules, [on(1, 300, { emergency: true })], new Set(), names)).toEqual([{ key: '1:300', reason: 'emergency', label: 'Dispatch' }]);
    expect(evaluateAlerts({ ...rules, emergency: false }, [on(1, 300, { emergency: true })], new Set())).toEqual([]);
  });

  test('a watched radio alerts once per call, uses its label, and reports the radio ID', () => {
    const seen = new Set<string>();
    const call = on(0, 200, { src_id: 1234, src_label: 'Engine 7' });
    expect(evaluateAlerts(rules, [call], seen)).toEqual([{ key: '0:200', reason: 'radio', label: 'Engine 7 (TG 200)', radioId: 1234 }]);
    expect(evaluateAlerts(rules, [call], seen)).toEqual([]);
    expect(evaluateAlerts(rules, [{ slot: 0, state: 3, tg_id: 200 }], seen)).toEqual([]);
    expect(evaluateAlerts(rules, [call], seen)).toHaveLength(1);
  });

  test('an unwatched radio, and a call frame with no radio ID (what an audio-only role receives), do not alert', () => {
    expect(evaluateAlerts(rules, [on(0, 200, { src_id: 9999 })], new Set())).toEqual([]);
    expect(evaluateAlerts(rules, [{ slot: 0, state: 2, tg_id: 200, tg_text: 'TG 200' }], new Set())).toEqual([]);
  });

  test('a keyword in the talkgroup or radio label alerts, case-insensitively, and reports the keyword', () => {
    const byRadio = evaluateAlerts(rules, [on(0, 200, { src_label: 'Mayday unit' })], new Set());
    expect(byRadio).toEqual([{ key: '0:200', reason: 'keyword', label: 'TG 200', keyword: 'mayday' }]);
    const byTalkgroup = evaluateAlerts(rules, [on(1, 200, { tg_text: 'MAYDAY net' })], new Set());
    expect(byTalkgroup.map((a) => a.reason)).toEqual(['keyword']);
    expect(evaluateAlerts(rules, [on(0, 200, { src_text: 'quiet' })], new Set())).toEqual([]);
  });

  test('a call matching several rules makes one alert, with the emergency first', () => {
    const alerts = evaluateAlerts(rules, [on(0, 100, { emergency: true, src_id: 1234, src_label: 'mayday unit' })], new Set());
    expect(alerts).toEqual([{ key: '0:100', reason: 'emergency', label: 'TG 100' }]);
  });

  test('a replayed snapshot call is recorded without alerting, and the same call starting live alerts', () => {
    const seen = new Set<string>();
    const call = on(0, 200, { src_id: 1234 });
    expect(evaluateAlerts(rules, [call], seen, new Map(), { replay: true })).toEqual([]);
    expect(evaluateAlerts(rules, [call], seen)).toEqual([]);
    expect(evaluateAlerts(rules, [{ slot: 0, state: 3, tg_id: 200 }], seen)).toEqual([]);
    expect(evaluateAlerts(rules, [call], seen)).toHaveLength(1);
  });
});

describe('event alert rules', () => {
  test('a watched radio alerts on its live events, once per event row', () => {
    const seen = new Set<string>();
    expect(evaluateEventAlerts(rules, [event({ source_id: 1234 })], seen)).toEqual([{
      key: 'main:0:1', reason: 'radio', label: 'Voice call', radioId: 1234,
    }]);
    // The host repeats and updates the same row; none of those alert again.
    expect(evaluateEventAlerts(rules, [event({ source_id: 1234 })], seen)).toEqual([]);
    expect(evaluateEventAlerts(rules, [event({ source_id: 1234, alias: 'Engine 7' })], seen)).toEqual([]);
    expect(evaluateEventAlerts(rules, [event({ source_id: 1234, push: 2 })], seen)).toHaveLength(1);
  });

  test('a keyword in the event text alerts, and an update that gains the keyword alerts too', () => {
    const seen = new Set<string>();
    expect(evaluateEventAlerts(rules, [event({ text: 'all quiet' })], seen)).toEqual([]);
    expect(evaluateEventAlerts(rules, [event({ text: 'MAYDAY MAYDAY' })], seen)).toEqual([{
      key: 'main:0:1', reason: 'keyword', label: 'MAYDAY MAYDAY · Voice call', keyword: 'mayday',
    }]);
    expect(evaluateEventAlerts(rules, [event({ text: 'MAYDAY MAYDAY' })], seen)).toEqual([]);
  });

  test('an event matching a watched radio and a keyword makes one alert reporting both', () => {
    expect(evaluateEventAlerts(rules, [event({ source_id: 1234, text: 'mayday' })], new Set())).toEqual([{
      key: 'main:0:1', reason: 'keyword', label: 'mayday · Voice call', radioId: 1234, keyword: 'mayday',
    }]);
  });

  test('an unwatched radio with no keyword does not alert', () => {
    expect(evaluateEventAlerts(rules, [event({ text: 'routine check' })], new Set())).toEqual([]);
  });

  test('a replayed event row is recorded without alerting, and updates to it do not alert either', () => {
    const seen = new Set<string>();
    expect(evaluateEventAlerts(rules, [event({ text: 'mayday' })], seen, { replay: true })).toEqual([]);
    expect(evaluateEventAlerts(rules, [event({ text: 'mayday, again' })], seen)).toEqual([]);
    expect(evaluateEventAlerts(rules, [event({ text: 'mayday', push: 2 })], seen)).toHaveLength(1);
  });

  test('rows without a host identity still deduplicate on their time, slot and parties', () => {
    const seen = new Set<string>();
    const row = { slot: 1, source_id: 1234, target_id: 100, event_time: 42, event: 'Voice call', text: '' };
    expect(evaluateEventAlerts(rules, [row], seen)).toHaveLength(1);
    expect(evaluateEventAlerts(rules, [{ ...row, text: 'later words' }], seen)).toEqual([]);
  });
});

describe('bandwidth filters', () => {
  const operator = ['live.view', 'live.spectrum', 'audio.listen', 'history.events'];
  test('full shows everything the role has', () => {
    expect(modeView('full', operator)).toEqual({ live: true, metrics: true, spectrum: true, audio: true, history: true, record: false });
  });
  test('low drops the spectrum and metrics, audio only drops the live view', () => {
    expect(modeView('low', operator)).toMatchObject({ live: true, metrics: false, spectrum: false, audio: true });
    expect(modeView('audio', operator)).toMatchObject({ live: false, metrics: false, spectrum: false, audio: true });
    expect(modeView('text', [...operator, 'audio.record'])).toEqual({ live: true, metrics: false, spectrum: false, audio: false, history: true, record: false });
  });
  test('a mode never adds what the role lacks', () => {
    expect(modeView('full', ['live.view'])).toEqual({ live: true, metrics: true, spectrum: false, audio: false, history: false, record: false });
    expect(modeView('full', ['audio.record'])).toMatchObject({ record: false });
    expect(modeView('full', ['audio.listen', 'audio.record']).record).toBe(true);
  });
});
