// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { isBlockedMode, resolveEntry, type PolicyEntry } from './policy';

const list: PolicyEntry[] = [
  { selector: '*', priority: 0 },
  { selector: '12*', priority: 5 },
  { selector: '1xxx', priority: 10 },
  { selector: '1200-1299', priority: 20 },
  { selector: '1201', priority: 80 },
];

it('decides a talkgroup by its exact row, then the narrowest range, then the most specific pattern', () => {
  expect(resolveEntry(list, 1201)?.priority).toBe(80);
  expect(resolveEntry(list, 1200)?.priority).toBe(20);
  expect(resolveEntry(list, 1250)?.priority).toBe(20);
  expect(resolveEntry(list, 1299)?.priority).toBe(20);
  expect(resolveEntry(list, 1300)?.priority).toBe(10);
  expect(resolveEntry(list, 1900)?.priority).toBe(10);
  expect(resolveEntry(list, 125)?.priority).toBe(5);
  expect(resolveEntry(list, 12000)?.priority).toBe(5);
  expect(resolveEntry(list, 9001)?.priority).toBe(0);
});

it('matches digit patterns the way the decoder does', () => {
  expect(resolveEntry([{ selector: '1xxx', priority: 1 }], 999)).toBeUndefined();
  expect(resolveEntry([{ selector: '1xxx', priority: 1 }], 1000)?.priority).toBe(1);
  expect(resolveEntry([{ selector: '*05', priority: 2 }], 105)?.priority).toBe(2);
  expect(resolveEntry([{ selector: '*05', priority: 2 }], 2005)?.priority).toBe(2);
  expect(resolveEntry([{ selector: '*05', priority: 2 }], 2004)).toBeUndefined();
});

it('treats B and DE as blocks and a learned D row as a radio alias', () => {
  expect(isBlockedMode('B')).toBe(true);
  expect(isBlockedMode('de')).toBe(true);
  expect(isBlockedMode('A')).toBe(false);
  expect(isBlockedMode(undefined)).toBe(false);
  expect(resolveEntry([{ selector: '100', priority: 99, mode: 'D' }], 100)).toBeUndefined();
});
