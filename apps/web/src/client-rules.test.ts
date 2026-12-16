// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { evaluateAlerts, modeView, parseTalkgroups } from './client-rules';

const rules = { talkgroups: [100], emergency: true };
const on = (slot: number, tg: number, extra = {}) => ({ slot, state: 2, tg_id: tg, tg_text: `TG ${tg}`, ...extra });

describe('alert rules', () => {
  test('parses talkgroup lists and ignores bad entries', () => {
    expect(parseTalkgroups('100, 200;300 x -4 1.5 99999999 100')).toEqual([100, 200, 300]);
    expect(parseTalkgroups('')).toEqual([]);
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
