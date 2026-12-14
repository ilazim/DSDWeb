// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';

export const themes = ['system', 'dark', 'light', 'amber', 'red'] as const;
export type Theme = (typeof themes)[number];
export type ResolvedTheme = Exclude<Theme, 'system'>;

const key = 'dsdweb.theme';
const labels: Record<Theme, string> = { system: 'System', dark: 'Dark', light: 'Light', amber: 'Amber', red: 'Red' };

export function loadTheme(): Theme {
  try {
    const saved = localStorage.getItem(key);
    return (themes as readonly string[]).includes(saved ?? '') ? saved as Theme : 'system';
  } catch { return 'system'; }
}

function systemTheme(): ResolvedTheme {
  return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(loadTheme);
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
  return { theme, setTheme, resolved };
}

export function ThemePicker({ theme, onChange }: { theme: Theme; onChange: (theme: Theme) => void }) {
  return (
    <label className="theme-picker micro muted">
      <span>THEME</span>
      <select aria-label="Color theme" value={theme} onChange={(event) => onChange(event.target.value as Theme)}>
        {themes.map((name) => <option key={name} value={name}>{labels[name]}</option>)}
      </select>
    </label>
  );
}
