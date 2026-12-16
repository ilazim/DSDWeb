// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

const block = (theme: string) => {
  const selector = theme === 'dark' ? ":root, [data-theme='dark']" : `[data-theme='${theme}']`;
  const start = css.indexOf(selector);
  return css.slice(start, css.indexOf('}', start));
};
const token = (body: string, name: string) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(body)?.[1] ?? '';
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const darkThemes = ['graphite', 'steel', 'phosphor', 'warm-night', 'high-contrast'];

it.each(['dark', 'light', 'amber', 'red', 'oled', 'oled-red', ...darkThemes])('disabled text keeps 4.5:1 contrast in the %s theme', (theme) => {
  const body = block(theme);
  const disabled = token(body, 'disabled');
  expect(disabled).not.toBe('');
  for (const surface of ['bg', 'pane', 'field']) expect(contrast(disabled, token(body, surface))).toBeGreaterThanOrEqual(4.5);
  expect(contrast(disabled, token(body, 'text'))).toBeLessThan(contrast(token(body, 'muted'), token(body, 'bg')) + 3);
  if (theme.startsWith('oled') || darkThemes.includes(theme)) {
    for (const surface of ['bg', 'pane', 'field']) expect(contrast(token(body, 'muted'), token(body, surface))).toBeGreaterThanOrEqual(4.5);
  }
  expect(css).toMatch(/:disabled[^}]*border-style:\s*dashed/);
});
