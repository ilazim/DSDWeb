// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatLocal, formatUtc, UtcClock } from './utc-clock';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('formats UTC and local time in 24-hour form', () => {
  const date = new Date(2026, 11, 15, 21, 2, 14);
  expect(formatLocal(date)).toBe('21:02:14');
  expect(formatUtc(new Date(Date.UTC(2026, 11, 15, 1, 2, 14)))).toBe('01:02:14Z');
});

it('shows UTC and local clocks and ticks each second', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 15, 21, 2, 14));
  render(<UtcClock />);
  const utc = screen.getByLabelText('UTC time');
  const local = screen.getByLabelText('Local time');
  expect(utc.textContent).toMatch(/^UTC \d{2}:\d{2}:\d{2}Z$/);
  expect(local.textContent).toMatch(/^LOCAL 21:02:14/);
  act(() => { vi.advanceTimersByTime(1000); });
  expect(screen.getByLabelText('Local time').textContent).toMatch(/^LOCAL 21:02:15/);
});
