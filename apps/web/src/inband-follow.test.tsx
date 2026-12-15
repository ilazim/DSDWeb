// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadRadioSettings } from './radio-settings';
import { receive, startReceiver, useReceiver } from './receiver-store';
import { SpanPlanPanel } from './span-plan-panel';
import { TrunkingPanel } from './trunking-panel';

const entries = [27, 28, 29, 30].map((channel_number, i) => ({ channel_number, frequency_hz: [428_063_500, 428_314_500, 428_563_250, 428_814_500][i], name: '', mode: '' as const }));
const map = { id: 'm', name: 'Site', entries } as never;
const status = (inband: unknown, vc = 390_700_000) => ({ type: 'status' as const, seq: 1, synctype: 0, available: true as const, protocol: 'P25p1',
  tunable: true, trunking: true, trunk_tuned: true, cc_freq_hz: 390_450_000, vc_freq_hz: vc, message: null, inband } as never);
const inband = (mode: string) => ({ mode, follows: 1, hw_retunes: 0, span_center_hz: 390_575_000, span_rate_hz: 1_024_000, listen_hz: 390_700_000 });

beforeEach(() => { localStorage.clear(); startReceiver(); });
afterEach(cleanup);

it('saves the in-band toggle with the radio settings and leaves it off by default', async () => {
  render(<TrunkingPanel command={vi.fn()} radioRunning />);
  const toggle = screen.getByRole('button', { name: 'Follow grants inside the captured span without retuning' });
  expect(toggle.textContent).toBe('Off');
  expect(loadRadioSettings().inband).toBeUndefined();
  await userEvent.click(toggle);
  expect(toggle.textContent).toBe('On');
  expect(loadRadioSettings().inband).toBe(true);
  await userEvent.click(toggle);
  expect(loadRadioSettings().inband).toBeUndefined();
});

it('says whether the voice channel is in the span or was retuned', () => {
  render(<TrunkingPanel command={vi.fn()} radioRunning />);
  const path = () => within(screen.getByLabelText('Trunking status')).queryByText(/In span|Retuned/)?.textContent;
  act(() => { useReceiver.setState({ status: status(inband('in_band')) }); });
  expect(path()).toBe('In span (no retune)');
  act(() => { useReceiver.setState({ status: status(inband('retuned'), 390_950_000) }); });
  expect(path()).toBe('Retuned');
  act(() => { useReceiver.setState({ status: status(null) }); });
  expect(path()).toBeUndefined();
});

it('collects granted voice channels, once each and never from announcements', () => {
  const system = (vc: number, extra = {}) => ({ type: 'system' as const, seq: 1, synctype: 0, vc_freq_hz: vc, ...extra }) as never;
  receive(system(390_700_000));
  receive(system(390_700_000));
  receive(system(0));
  receive(system(390_500_000, { p25_neighbors: [{ freq_hz: 395_000_000, wacn: null, sysid: 1, rfss: 1, site: 2, current_cc: false }] }));
  expect(useReceiver.getState().grantedHz).toEqual([390_500_000, 390_700_000]);
});

it('shows the plan for the selected map and stores it, with in-band on, when applied', async () => {
  act(() => { useReceiver.setState({ system: { type: 'system', seq: 1, synctype: 0, cc_freq_hz: 427_562_500 } as never }); });
  render(<SpanPlanPanel map={map} />);
  const plan = screen.getByLabelText('Planned span');
  expect(within(plan).getByText('1.920 MS/s')).toBeTruthy();
  expect(within(plan).getByText(/LCN 27, LCN 28, LCN 29, LCN 30/)).toBeTruthy();
  expect(screen.getByText('All channels fit')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Apply to radio settings' }));
  expect(loadRadioSettings()).toMatchObject({ sampleRate: 1_920_000, inband: true });
  expect(loadRadioSettings().spanCenterHz).toBeGreaterThan(0);
});

it('lists the LCNs left outside a span that cannot hold them', () => {
  act(() => { useReceiver.setState({ system: { type: 'system', seq: 1, synctype: 0, cc_freq_hz: 390_450_000 } as never }); });
  const far = { id: 'f', name: 'Wide', entries: [{ ...entries[0], channel_number: 1, frequency_hz: 390_500_000 }, { ...entries[0], channel_number: 2, frequency_hz: 394_500_000 }] } as never;
  render(<SpanPlanPanel map={far} />);
  const plan = screen.getByLabelText('Planned span');
  expect(within(plan).getByText('LCN 2')).toBeTruthy();
  expect(screen.getByText('1 outside')).toBeTruthy();
});
