// SPDX-License-Identifier: GPL-3.0-or-later
import type { RtlSdrSettings } from '@dsdweb/inputs';
import { useEffect, useState } from 'react';

const key = 'dsdweb.rtl-settings';
const defaults: RtlSdrSettings = { frequencyHz: 390_450_000, gainDb: 28, ppm: 46, biasTee: false, sampleRate: 1_152_000, autoPpm: false };

export function validSetting<K extends keyof RtlSdrSettings>(name: K, value: unknown): value is RtlSdrSettings[K] {
  if (name === 'biasTee' || name === 'autoPpm' || name === 'inband') return typeof value === 'boolean';
  if (name === 'gainDb' && value === null) return true;
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  switch (name) {
    case 'frequencyHz': return value > 0 && value <= 1_766_000_000;
    case 'gainDb': return value >= 1 && value <= 49;
    case 'ppm': return Math.abs(value) <= 300;
    case 'sampleRate': return value >= 1_024_000 && value <= 2_400_000;
    case 'spanCenterHz': return value > 0 && value <= 1_766_000_000;
    default: return false;
  }
}

export function loadRadioSettings(): RtlSdrSettings {
  try {
    const saved: Partial<RtlSdrSettings> | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!saved) return { ...defaults };
    const { frequencyHz, gainDb, ppm, biasTee, sampleRate, autoPpm, inband, spanCenterHz } = saved;
    return {
      frequencyHz: validSetting('frequencyHz', frequencyHz) ? frequencyHz : defaults.frequencyHz,
      gainDb: validSetting('gainDb', gainDb) ? gainDb : defaults.gainDb,
      ppm: validSetting('ppm', ppm) ? ppm : defaults.ppm,
      biasTee: validSetting('biasTee', biasTee) ? biasTee : defaults.biasTee,
      sampleRate: validSetting('sampleRate', sampleRate) ? sampleRate : defaults.sampleRate,
      autoPpm: validSetting('autoPpm', autoPpm) ? autoPpm : defaults.autoPpm,
      ...(validSetting('inband', inband) && inband ? { inband } : {}),
      ...(validSetting('spanCenterHz', spanCenterHz) ? { spanCenterHz } : {}),
    };
  } catch { return { ...defaults }; }
}

export const radioSettingsEvent = 'dsdweb:radio-settings';

export function saveRadioSettings(settings: RtlSdrSettings) {
  try { localStorage.setItem(key, JSON.stringify(settings)); } catch { /* Storage may be disabled. */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(radioSettingsEvent));
}

/** Saves a change to the stored radio settings; the source panel and the trunking block follow it. */
export function updateRadioSettings(change: Partial<RtlSdrSettings>) {
  const next = { ...loadRadioSettings(), ...change };
  if (!next.inband) { delete next.inband; delete next.spanCenterHz; }
  saveRadioSettings(next);
}

/** The stored radio settings, following changes made anywhere in the page. */
export function useRadioSettings() {
  const [settings, setSettings] = useState(loadRadioSettings);
  useEffect(() => {
    const refresh = () => setSettings(loadRadioSettings());
    window.addEventListener(radioSettingsEvent, refresh);
    return () => window.removeEventListener(radioSettingsEvent, refresh);
  }, []);
  return settings;
}
