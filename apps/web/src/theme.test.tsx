// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemePicker, loadTheme, useTheme } from './theme';

let prefersLight = false;
const listeners = new Set<() => void>();

beforeEach(() => {
  localStorage.clear();
  prefersLight = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query.includes('light') && prefersLight; },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
});
afterEach(() => { cleanup(); listeners.clear(); vi.unstubAllGlobals(); });

function Harness() {
  const { theme, setTheme, resolved } = useTheme();
  return <><ThemePicker theme={theme} onChange={setTheme} /><output>{resolved}</output></>;
}

it('follows the system scheme until a theme is chosen, then remembers it', () => {
  prefersLight = true;
  render(<Harness />);
  expect(document.documentElement.dataset.theme).toBe('light');

  fireEvent.change(screen.getByLabelText('Color theme'), { target: { value: 'amber' } });
  expect(document.documentElement.dataset.theme).toBe('amber');
  expect(document.querySelector('output')?.textContent).toBe('amber');
  expect(loadTheme()).toBe('amber');
});

it('tracks system changes while set to System and ignores unknown saved values', () => {
  localStorage.setItem('dsdweb.theme', 'neon');
  expect(loadTheme()).toBe('system');
  render(<Harness />);
  expect(document.documentElement.dataset.theme).toBe('graphite');
  prefersLight = true;
  listeners.forEach((listener) => listener());
  expect(document.documentElement.dataset.theme).toBe('light');
});
