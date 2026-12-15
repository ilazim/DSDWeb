// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadPolicy, policyKey, sessionPolicy, setPolicy, usePolicy } from './follow-policy';
import { useLists } from './lists-store';
import { ReceiverPanel } from './receiver-panel';
import { receive, useReceiver } from './receiver-store';
import { PolicyRows } from './trunking-panel';
import { modeLabel } from './list-pages';

beforeEach(() => { localStorage.clear(); usePolicy.setState(loadPolicy()); useLists.setState({ groups: [], groupId: '' }); });
afterEach(cleanup);

it('defaults to following everything with encrypted audio muted', () => {
  expect(loadPolicy()).toEqual({ followListed: false, skipEncrypted: false, muteEncrypted: true });
});

it('saves changes and ignores malformed saved values', () => {
  setPolicy({ followListed: true, muteEncrypted: false });
  expect(JSON.parse(localStorage.getItem(policyKey)!)).toEqual({ followListed: true, skipEncrypted: false, muteEncrypted: false });
  expect(loadPolicy()).toEqual({ followListed: true, skipEncrypted: false, muteEncrypted: false });
  localStorage.setItem(policyKey, '{"followListed":"yes","muteEncrypted":0}');
  expect(loadPolicy()).toEqual({ followListed: false, skipEncrypted: false, muteEncrypted: true });
});

it('sends the active group list only when following listed talkgroups', () => {
  const group = { id: 'g', name: 'Fire', rows: [{ id: 'r', list_id: 'g', position: 0, selector: '1', mode: 'A', name: 'One', tag: '',
    tags: '', priority: 0, preempt: false, audio: true, record: true, stream: true }] } as never;
  useLists.setState({ groups: [group], groupId: 'g' });
  expect(sessionPolicy({ followListed: false, skipEncrypted: true, muteEncrypted: true })).toEqual({ skipEncrypted: true, muteEncrypted: true });
  const on = sessionPolicy({ followListed: true, skipEncrypted: false, muteEncrypted: false });
  expect(on.followListedCsv).toContain('One');
  expect(on.muteEncrypted).toBe(false);
});

it('toggles the three settings from the trunking block', async () => {
  render(<PolicyRows hasGroup={false} />);
  await userEvent.click(screen.getByRole('button', { name: 'Follow only listed talkgroups' }));
  await userEvent.click(screen.getByRole('button', { name: 'Skip encrypted calls without a key' }));
  await userEvent.click(screen.getByRole('button', { name: 'Mute encrypted audio' }));
  expect(usePolicy.getState()).toMatchObject({ followListed: true, skipEncrypted: true, muteEncrypted: false });
  expect(screen.getByText('Select a group list')).toBeTruthy();
});

it('labels talkgroup modes', () => {
  const row = (mode: string) => ({ mode }) as never;
  expect([modeLabel(row('A')), modeLabel(row('B')), modeLabel(row('DE'))]).toEqual(['Allow', 'Block', 'Encrypted lockout']);
});

it('marks live encrypted calls as muted unless muting is off', () => {
  render(<ReceiverPanel />);
  act(() => {
    useReceiver.setState({ phase: 'Decoding' });
    receive({ type: 'call', seq: 1, slots: [{ slot: 0, state: 2, protocol_label: 'P25p1', kind: 2, tg_id: 5, src_id: 1, enc: true }] });
  });
  const row = within(screen.getByRole('row', { name: 'Slot 1 call' }));
  expect(row.getByText('Muted (no key)')).toBeTruthy();
  act(() => setPolicy({ muteEncrypted: false }));
  expect(row.getByText('ENC')).toBeTruthy();
});
