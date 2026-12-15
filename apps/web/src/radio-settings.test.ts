// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';
import { loadRadioSettings, saveRadioSettings, validSetting } from './radio-settings';

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  } });
});

describe('radio settings autoPpm', () => {
  it('defaults to off and validates booleans only', () => {
    expect(loadRadioSettings().autoPpm).toBe(false);
    expect(validSetting('autoPpm', true)).toBe(true);
    expect(validSetting('autoPpm', 1)).toBe(false);
  });

  it('round-trips and ignores invalid saved values', () => {
    saveRadioSettings({ ...loadRadioSettings(), autoPpm: true });
    expect(loadRadioSettings().autoPpm).toBe(true);
    store.set('dsdweb.rtl-settings', JSON.stringify({ ppm: 40, autoPpm: 'yes' }));
    expect(loadRadioSettings()).toMatchObject({ ppm: 40, autoPpm: false });
  });
});
