// SPDX-License-Identifier: GPL-3.0-or-later
import { exportChannelMapCsv, importChannelMapCsv, type ChannelEntry } from '@dsdweb/shared';
import { expect, test } from 'vitest';
import { inSpan, toDraft, tunerSpan, validateDraft, withEntry, withoutEntry } from './channel-map-edit';

const rows: ChannelEntry[] = [
  { channel_number: 1, frequency_hz: 851_000_000, name: 'A', mode: 'p25' },
  { channel_number: 2, frequency_hz: 852_000_000, name: 'B', mode: '' },
];
const draft = (over: object) => ({ channel_number: '3', mhz: '853.5', name: 'C', mode: 'dmr', ...over });

test('validates LCN and frequency', () => {
  expect(validateDraft(draft({}), rows).entry).toMatchObject({ channel_number: 3, frequency_hz: 853_500_000 });
  for (const bad of [{ channel_number: '1.5' }, { channel_number: '' }, { channel_number: '2' }, { mhz: '0.5' },
    { mhz: '1767' }, { mhz: 'x' }, { name: 'a,b' }]) expect(validateDraft(draft(bad), rows).error).toBeTruthy();
  expect(validateDraft(draft({ channel_number: '1' }), rows, 0).entry).toBeTruthy();
  expect(validateDraft(draft({ mhz: '1' }), rows).entry?.frequency_hz).toBe(1_000_000);
});

test('edited rows round-trip through CSV without device keys', () => {
  const withKey = [{ ...rows[0], single_key_hex: 'secret' } as ChannelEntry, rows[1]];
  const edited = withEntry(withKey, validateDraft(draft({ channel_number: '1', name: 'Edited' }), withKey, 0).entry!, 0);
  const csv = exportChannelMapCsv(withoutEntry(edited, 1));
  expect(csv).not.toMatch(/secret|single_key/);
  expect(importChannelMapCsv(csv)).toEqual([{ channel_number: 1, frequency_hz: 853_500_000, name: 'Edited', mode: 'dmr' }]);
  expect(toDraft(rows[0]).mhz).toBe('851.000000');
});

test('span coverage uses 80% of the sample rate', () => {
  const span = tunerSpan(851_500_000, 2_000_000);
  expect(span).toEqual({ low: 850_700_000, high: 852_300_000 });
  expect(rows.map((row) => inSpan(row, span))).toEqual([true, true]);
  expect(inSpan({ ...rows[0], frequency_hz: 852_400_000 }, span)).toBe(false);
});
