// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { hostCredential } from './host-credential-store';

test('the host credential is lazy, browser-local and shares one value across concurrent opens', async () => {
  expect(await hostCredential('preview', 'roof', false)).toBeUndefined();
  const [a, b] = await Promise.all([hostCredential('preview', 'roof', true), hostCredential('preview', 'roof', true)]);
  expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(b).toBe(a);
  expect(await hostCredential('preview', 'roof', false)).toBe(a);
  expect(await hostCredential('test', 'roof', false)).toBeUndefined();
  expect(await hostCredential('preview', 'portable', true)).not.toBe(a);
});
