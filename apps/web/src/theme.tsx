// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useState } from 'react';

export const themes = ['system', 'graphite', 'steel', 'phosphor', 'warm-night', 'high-contrast', 'dark', 'light', 'amber', 'red', 'oled', 'oled-red'] as const;
export type Theme = (typeof themes)[number];
export type ResolvedTheme = Exclude<Theme, 'system'>;

const key = 'dsdweb.theme';
const stampKey = 'dsdweb.theme.at';
const labels: Record<Theme, string> = {
  system: 'System', graphite: 'Graphite', steel: 'Steel', phosphor: 'Phosphor', 'warm-night': 'Warm night',
  'high-contrast': 'High contrast', dark: 'Dark (classic)', light: 'Light', amber: 'Amber', red: 'Red',
  oled: 'OLED dark', 'oled-red': 'OLED red',
};

export function loadTheme(): Theme {
  try {
    const saved = localStorage.getItem(key);
    return (themes as readonly string[]).includes(saved ?? '') ? saved as Theme : 'system';
  } catch { return 'system'; }
}

/** When the theme was last chosen (ms since epoch), or 0 if never chosen on this device. */
export function themeChangedAt(): number {
  try { return Number(localStorage.getItem(stampKey)) || 0; } catch { return 0; }
}

function systemTheme(): ResolvedTheme {
  return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'graphite';
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(loadTheme);
  const [resolved, setResolved] = useState<ResolvedTheme>(() => theme === 'system' ? systemTheme() : theme);
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      const next = theme === 'system' ? systemTheme() : theme;
      document.documentElement.dataset.theme = next;
      setResolved(next);
    };
    apply();
    try { localStorage.setItem(key, theme); } catch { /* Storage may be disabled. */ }
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, [theme]);
  const setTheme = useCallback((next: Theme) => {
    try { localStorage.setItem(stampKey, String(Date.now())); } catch { /* Storage may be disabled. */ }
    setThemeState(next);
  }, []);
  /** Adopt a theme from the account; `at` is the remote row's time so it does not count as a local edit. */
  const applyRemote = useCallback((next: Theme, at: number) => {
    try { localStorage.setItem(stampKey, String(at)); } catch { /* Storage may be disabled. */ }
    setThemeState(next);
  }, []);
  return { theme, setTheme, applyRemote, resolved };
}

export function ThemePicker({ theme, onChange }: { theme: Theme; onChange: (theme: Theme) => void }) {
  return (
    <label className="cell">
      <span>Theme</span>
      <select aria-label="Color theme" value={theme} onChange={(event) => onChange(event.target.value as Theme)}>
        {themes.map((name) => <option key={name} value={name}>{labels[name]}</option>)}
      </select>
    </label>
  );
}
