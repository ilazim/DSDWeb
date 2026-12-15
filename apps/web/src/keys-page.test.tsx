// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import 'fake-indexeddb/auto';
import { openKeyStore } from '@dsdweb/keys';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { KeysPage } from './keys-page';
import { buildKey, database, selectedKeysKey, selectedSessionKeys } from './keys-store';
import { ppmLabel } from './app';

const secret = '00112233445566778899aabbccddeeff';

afterEach(async () => {
  cleanup();
  localStorage.clear();
  const store = await openKeyStore(database);
  for (const { id } of await store.list()) await store.remove(id);
  store.close();
});

it('adds, lists without showing key values, selects and deletes a profile', async () => {
  const user = userEvent.setup();
  render(<KeysPage />);
  expect(screen.getByText(/never sync/)).toBeTruthy();
  await user.type(screen.getByLabelText('Profile name'), 'Test profile');
  await user.type(screen.getByLabelText('Key value'), secret);
  await user.click(screen.getByRole('button', { name: 'Save' }));
  const row = await screen.findByRole('row', { name: /Test profile/ });
  expect(row.textContent).toContain('aes');
  expect(document.body.textContent).not.toContain(secret);
  await user.click(screen.getByLabelText('Use Test profile'));
  const keys = await selectedSessionKeys();
  expect(keys).toEqual([{ kind: 'aes', value: secret }]);
  await user.click(screen.getByRole('button', { name: 'Delete Test profile' }));
  await waitFor(() => expect(screen.queryByText('Test profile')).toBeNull());
  expect(localStorage.getItem(selectedKeysKey)).toBeNull();
  expect(await selectedSessionKeys()).toBeUndefined();
});

it('rejects invalid values and imports an exported file', async () => {
  const user = userEvent.setup();
  expect(() => buildKey('aes', 'zz')).toThrow();
  expect(buildKey('basic-privacy', '12')).toEqual({ kind: 'basic-privacy', value: 12 });
  const store = await openKeyStore(database);
  await store.put({ name: 'Exported', keys: [buildKey('aes', secret)] });
  const file = await store.exportFile('pass');
  for (const { id } of await store.list()) await store.remove(id);
  store.close();
  render(<KeysPage />);
  await user.type(screen.getByLabelText('File passphrase'), 'pass');
  await user.upload(screen.getByLabelText('Import key file'), new File([file], 'keys.json'));
  expect(await screen.findByRole('row', { name: /Exported/ })).toBeTruthy();
});

it('labels the effective PPM', () => {
  expect(ppmLabel(5, true)).toBe('AUTO +5');
  expect(ppmLabel(-3, false)).toBe('-3');
  expect(ppmLabel(undefined)).toBe('—');
});
