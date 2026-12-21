// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createReceiver, type ReplayState } from './receiver-store';
import { spanOptions, useReplay } from './replay';

const hooks = vi.hoisted(() => {
  const listen = () => () => {};
  return {
    register: vi.fn(), refresh: vi.fn(),
    engine: { command: vi.fn(), start: vi.fn(), stop: vi.fn(async () => {}), setVisuals: vi.fn(),
      subscribe: listen, onLog: listen, onStatus: listen, onExit: listen, audio: { detach: vi.fn() } },
  };
});
vi.mock('@dsdweb/engine', async (load) => ({ ...await load<typeof import('@dsdweb/engine')>(), createEngine: () => hooks.engine }));
vi.mock('./remote-host', () => ({ registerHostReceiver: hooks.register.mockReturnValue(() => {}), refreshHostReceiverControls: hooks.refresh,
  hostAudio: { forReceiver: () => ({}) }, forwardTelemetry: vi.fn(), setHostReceiverState: vi.fn(), liveHostService: vi.fn() }));

it('only changes the selected RTL-SDR configuration while idle, with no decoder command or hardware I/O', async () => {
  const store = createReceiver();
  const { result, unmount } = renderHook(() => useReplay(false, 'main', 'Main', store));
  const host = hooks.register.mock.lastCall![1];
  const input = { kind: 'rtl-sdr' as const, read: vi.fn(), connect: vi.fn() };
  const change = (enabled: boolean, allowed = true) => host.control('session.set_simultaneous', { enabled }, () => allowed);
  act(() => result.current.decode.setMode('p25-phase1'));
  await expect(change(true)).rejects.toThrow(/unavailable/);
  act(() => result.current.decode.setRemoteSource(input));
  expect(host.controls().session.simultaneous).toEqual({ enabled: false, active: false });
  await expect(change(true, false)).rejects.toThrow(/authorized/);
  await act(async () => { await expect(change(true)).resolves.toEqual({ status: 'enabled' }); });
  expect(result.current.decode.simultaneous).toBe(true);
  expect(host.controls().session.simultaneous.enabled).toBe(true);
  for (const phase of ['Starting', 'Decoding', 'Stopping', 'Recovering RTL-SDR'] satisfies ReplayState[]) {
    store.setState({ phase });
    await expect(change(false)).rejects.toThrow();
    await expect(host.control('session.set_mode', { mode: 'dmr', idleOnly: true }, () => true)).rejects.toThrow();
    expect(host.controls().session.mode).toBe('p25-phase1');
    expect(host.controls().session.simultaneous.enabled).toBe(true);
  }
  store.setState({ phase: 'Stopped' });
  act(() => result.current.decode.setSimultaneous(false));
  expect(host.controls().session.simultaneous.enabled).toBe(false);
  await act(async () => { await expect(host.control('session.set_mode', { mode: 'dmr', idleOnly: true }, () => true)).resolves.toEqual({ status: 'configured' }); });
  expect(result.current.decode.mode).toBe('dmr');
  await act(async () => { await change(true); await change(false); });
  expect(result.current.decode.simultaneous).toBe(false);
  expect(store.getState().phase).toBe('Stopped');
  expect(hooks.engine.command).not.toHaveBeenCalled();
  expect(hooks.engine.start).not.toHaveBeenCalled();
  expect(hooks.engine.stop).not.toHaveBeenCalled();
  expect(input.connect).not.toHaveBeenCalled();
  expect(spanOptions('p25-phase1', true, 'cqpsk')).toEqual({ modulation: 'cqpsk' });
  expect(spanOptions('p25-phase2', true, 'c4fm')).toEqual({ modulation: 'cqpsk' });
  expect(spanOptions('dmr', true, 'c4fm')).toBeDefined();
  expect(spanOptions('auto', true, 'c4fm')).toBeUndefined();
  unmount();
});
