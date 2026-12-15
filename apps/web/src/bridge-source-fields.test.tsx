// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import type { BridgeInput } from '@dsdweb/inputs';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { BridgeSourceFields } from './bridge-source-fields';

afterEach(() => { cleanup(); localStorage.clear(); });

const props = { url: 'ws://127.0.0.1:1/bridge', token: '', setUrl: vi.fn(), setToken: vi.fn(), frequency: '100', setFrequency: vi.fn() };
const stored = () => JSON.parse(localStorage.getItem('dsdweb.rtl-settings')!).autoPpm;

it('applies AUTO PPM live on a running rtl_tcp bridge', async () => {
  const input = { tunable: true, options: { mode: 'rtl-tcp' }, setAutoPpm: vi.fn().mockResolvedValue(undefined) } as unknown as BridgeInput;
  render(<BridgeSourceFields {...props} busy input={input} />);
  const auto = screen.getByRole<HTMLButtonElement>('button', { name: 'Automatic correction' });
  expect(auto.disabled).toBe(false);
  await userEvent.click(auto);
  expect(input.setAutoPpm).toHaveBeenCalledWith(true);
  await waitFor(() => expect(auto.getAttribute('aria-pressed')).toBe('true'));
  expect(stored()).toBe(true);
});

it('keeps the stored choice when the live change fails', async () => {
  const input = { tunable: true, options: { mode: 'rtl-tcp' }, setAutoPpm: vi.fn().mockRejectedValue(new Error('no tuner')) } as unknown as BridgeInput;
  render(<BridgeSourceFields {...props} busy input={input} />);
  await userEvent.click(screen.getByRole('button', { name: 'Automatic correction' }));
  expect((await screen.findByRole('alert')).textContent).toContain('no tuner');
  expect(localStorage.getItem('dsdweb.rtl-settings')).toBeNull();
});

it('disables AUTO on a running PCM bridge and explains why', () => {
  const input = { tunable: false, options: { mode: 'pcm', rigctl: false } } as unknown as BridgeInput;
  render(<BridgeSourceFields {...props} busy input={input} />);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Automatic correction' }).disabled).toBe(true);
  expect(screen.getByText('Applies at the next start')).toBeTruthy();
});

it('toggles AUTO before connecting', async () => {
  render(<BridgeSourceFields {...props} busy={false} />);
  await userEvent.click(screen.getByRole('button', { name: 'Automatic correction' }));
  expect(stored()).toBe(true);
});
