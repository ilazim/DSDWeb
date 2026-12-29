// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineAudio } from '@dsdweb/engine';
import type { ApiCommand, ApiEventRow, SystemIdentity } from '@dsdweb/shared';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ActivityPanel } from './activity-panel';
import { AudioPanel } from './audio-panel';
import { ReceiverPanel, SystemPanel, systemTypeLabel, vendorLabel } from './receiver-panel';
import { appendLog, createReceiver, receive, startReceiver, useReceiver } from './receiver-store';
import { QualityPanel } from './quality-panel';
import { PositionMap } from './position-map';
import { wavHeader } from './recordings';
import { SourcePanel } from './source-panel';
import { loadPlots, plotsKey, usePlotsSetting } from './plots-setting';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  startReceiver();
});

it('retains a radio scope on the same ended call, but does not give it to another call using the same source ID', () => {
  const store = createReceiver();
  const call = { slot: 0, state: 2 as const, protocol_label: 'P25p1', tg_id: 10, src_id: 42, call_epoch: '1' };
  receive({ type: 'call', seq: 1, slots: [{ ...call, radio_scope: 'P25 BEE00-125' }] }, store);
  receive({ type: 'call', seq: 2, slots: [{ ...call, state: 3 }] }, store);
  expect(store.getState().calls[0].radio_scope).toBe('P25 BEE00-125');
  receive({ type: 'call', seq: 3, slots: [{ ...call, state: 3, call_epoch: '2' }] }, store);
  expect(store.getState().calls[0].radio_scope).toBeUndefined();
});

it('shows measured quality and distinguishes missing RF readings from zero', () => {
  render(<QualityPanel />);
  act(() => {
    receive({ type: 'metrics', seq: 1, snr_db: 0, auto_ppm_enabled: true, auto_ppm_locked: true, auto_ppm_locked_ppm: 46 });
    receive({ type: 'quality', seq: 2, valid: true, voice_fec: { valid: true, ok: 7, err: 2, ok_pct: 77.8 } });
  });
  expect(screen.getByText('0.0 dB')).toBeTruthy();
  expect(screen.getByText('Locked · 46 ppm')).toBeTruthy();
  expect(screen.getByText('7 / 2')).toBeTruthy();
  act(() => receive({ type: 'metrics', seq: 3, snr_db: null, auto_ppm_enabled: false }));
  expect(screen.queryByText('0.0 dB')).toBeNull();
  expect(screen.getByText('Off')).toBeTruthy();
});

it('moves a known radio marker and leaves the basemap offline by default', () => {
  render(<PositionMap />);
  const position = { type: 'position' as const, seq: 1, pos_stream: '1', pos_seq: 1, protocol: 0, flags: 0,
    lat: 0, lon: 0, source_id: 100, source_text: '', label: 'Test radio', rx_time: 1760000000 };
  act(() => {
    receive(position);
    receive({ ...position, seq: 2, pos_seq: 2, lat: 45, lon: 90 });
  });
  const map = screen.getByRole('img', { name: 'Radio position map' });
  expect(map.querySelectorAll('circle')).toHaveLength(1);
  expect(map.querySelector('circle')?.getAttribute('cx')).toBe('448.5');
  expect(map.querySelector('image')).toBeNull();
  expect(screen.getByText('Test radio · 45.00000, 90.00000')).toBeTruthy();
});

it('writes a mono signed-16-bit WAV header with the exact PCM frame length', () => {
  const view = new DataView(wavHeader(8000, 320));
  expect(view.getUint32(4, true)).toBe(356);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(24, true)).toBe(8000);
  expect(view.getUint16(34, true)).toBe(16);
  expect(view.getUint32(40, true)).toBe(320);
});

it('starts from a dropped WAV and offers pinned modes', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  const start = vi.fn();
  render(<SourcePanel busy={false} stopping={false} onStart={start} onStop={vi.fn()} />);
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Start decode' });
  expect(button.disabled).toBe(true);
  expect(screen.getByRole<HTMLOptionElement>('option', { name: 'TETRA (I/Q only)' }).disabled).toBe(true);
  const file = new File([new Uint8Array([1, 2])], 'demo.wav');
  fireEvent.drop(screen.getByText('Choose WAV file'), { dataTransfer: { files: [file] } });
  await userEvent.selectOptions(screen.getByLabelText('Decode mode'), 'dmr');
  await userEvent.click(button);
  const [read, mode] = start.mock.calls[0];
  expect(mode).toBe('dmr');
  expect(await read()).toEqual({ kind: 'wav', data: new Uint8Array([1, 2]) });
});

it('requires both I/Q files and allows TETRA for I/Q', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  const start = vi.fn();
  render(<SourcePanel busy={false} stopping={false} onStart={start} onStop={vi.fn()} />);
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText('Input source'), 'iq');
  await user.selectOptions(screen.getByLabelText('Decode mode'), 'tetra');
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Start decode' });
  const sidecar = '{"data_file":"signal.iq"}';
  await user.upload(screen.getByLabelText('I/Q sidecar'), new File([sidecar], 'signal.iq.json'));
  expect(button.disabled).toBe(true);
  await user.upload(screen.getByLabelText('I/Q data'), new File([new Uint8Array([4])], 'signal.iq'));
  await user.click(button);
  const [read, mode] = start.mock.calls[0];
  expect(mode).toBe('tetra');
  expect(await read()).toEqual({ kind: 'iq', data: new Uint8Array([4]), sidecar });
});

it('reports missing input capabilities and disables connecting without WebUSB', async () => {
  vi.stubGlobal('crossOriginIsolated', false);
  render(<SourcePanel busy={false} stopping={false} onStart={vi.fn()} onStop={vi.fn()} />);
  expect(screen.getByText(/Unsupported browser/)).toBeTruthy();
  expect(screen.getByText(/WebUSB unavailable/)).toBeTruthy();
  expect(screen.getByText(/Cross-origin isolation is required/)).toBeTruthy();
  await userEvent.selectOptions(screen.getByLabelText('Input source'), 'rtl-sdr');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' }).disabled).toBe(true);
});

it('restores radio settings, including Auto gain, across mounts', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  const props = { busy: false, stopping: false, onStart: vi.fn(), onStop: vi.fn() };
  const first = render(<SourcePanel {...props} />);
  await userEvent.selectOptions(screen.getByLabelText('Input source'), 'rtl-sdr');
  expect(screen.getByLabelText<HTMLInputElement>('PPM').value).toBe('46');
  expect(screen.getByLabelText<HTMLSelectElement>('Gain').value).toBe('28');
  await userEvent.selectOptions(screen.getByLabelText('Gain'), 'auto');
  const frequency = screen.getByLabelText('Frequency (MHz)');
  fireEvent.change(frequency, { target: { value: '391.125' } });
  fireEvent.blur(frequency);
  first.unmount();
  render(<SourcePanel {...props} />);
  await userEvent.selectOptions(screen.getByLabelText('Input source'), 'rtl-sdr');
  expect(screen.getByLabelText<HTMLInputElement>('Frequency (MHz)').value).toBe('391.125');
  expect(screen.getByLabelText<HTMLSelectElement>('Gain').value).toBe('auto');
});

it('toggles AUTO PPM before connecting and clears it on a manual PPM entry', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  render(<SourcePanel busy={false} stopping={false} onStart={vi.fn()} onStop={vi.fn()} />);
  await userEvent.selectOptions(screen.getByLabelText('Input source'), 'rtl-sdr');
  const auto = screen.getByRole('button', { name: 'Automatic correction' });
  expect(auto.getAttribute('aria-pressed')).toBe('false');
  await userEvent.click(auto);
  expect(auto.getAttribute('aria-pressed')).toBe('true');
  expect(JSON.parse(localStorage.getItem('dsdweb.rtl-settings')!).autoPpm).toBe(true);
  const ppm = screen.getByLabelText('PPM');
  fireEvent.change(ppm, { target: { value: '12' } });
  fireEvent.blur(ppm);
  expect(auto.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByLabelText<HTMLInputElement>('PPM').value).toBe('12');
});

it('plans the entire Multi-VFO list before requesting USB and locks editing while running', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  const device = { vendorId: 0x0bda, productId: 0x2838, serialNumber: 'test-radio' };
  const requestDevice = vi.fn(async () => device);
  Object.defineProperty(navigator, 'usb', { configurable: true, value: Object.assign(new EventTarget(), { getDevices: async () => [device], requestDevice }) });
  const props = { busy: false, stopping: false, onStart: vi.fn(), onStartVfo: vi.fn(), onStop: vi.fn(),
    decode: { mode: 'p25-phase1' as const, setMode: vi.fn(), setRemoteSource: vi.fn() } };
  try {
    const page = render(<SourcePanel {...props} />);
    await userEvent.selectOptions(screen.getByLabelText('Input source'), 'rtl-sdr-multi-vfo');
    const connect = screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' });
    expect(connect.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('VFO 1 frequency (MHz)'), { target: { value: '600.15' } });
    await userEvent.click(screen.getByRole('button', { name: 'Add VFO' }));
    const second = screen.getByLabelText<HTMLInputElement>('VFO 2 frequency (MHz)');
    fireEvent.change(second, { target: { value: '600.150000' } });
    expect(screen.getByText('VFO frequencies must be distinct.')).toBeTruthy();
    expect(connect.disabled).toBe(true);
    fireEvent.change(second, { target: { value: '602.4' } });
    expect(screen.getByText(/No supported RTL-SDR sample rate/)).toBeTruthy();
    expect(connect.disabled).toBe(true);
    expect(requestDevice).not.toHaveBeenCalled();
    fireEvent.change(second, { target: { value: '600.4' } });
    await userEvent.click(connect);
    expect(props.onStart).not.toHaveBeenCalled();
    expect(props.onStartVfo).toHaveBeenCalledWith(expect.any(Function), {
      frequencies: [600_150_000, 600_400_000], plan: { tunerHz: 600_275_000, rateHz: 1_024_000 },
    });
    const radio = await props.onStartVfo.mock.calls[0][0]();
    expect(radio.settings).toMatchObject({ frequencyHz: 600_275_000, sampleRate: 1_024_000, autoPpm: false });
    page.rerender(<SourcePanel {...props} busy running />);
    expect(second.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Remove VFO 2' }).disabled).toBe(true);
    expect(screen.queryByLabelText('Allow remote start and mode changes')).toBeNull();
    expect(screen.queryByLabelText('Decode mode')).toBeNull();
  } finally { Reflect.deleteProperty(navigator, 'usb'); }
});

it('shows per-slot identity and retains the last call after idle telemetry', () => {
  render(<ReceiverPanel />);
  act(() => {
    receive({ type: 'call', seq: 1, slots: [
      { slot: 0, state: 2, protocol_label: 'P25p1', tg_id: 1, src_id: 1, src_label: 'Dispatch', enc: true, emergency: true },
      { slot: 1, state: 2, protocol_label: 'DMR', tg_id: 100, src_id: 1001 },
    ] });
    receive({ type: 'call', seq: 2, slots: [] });
  });
  const slot = within(screen.getByRole('row', { name: 'Slot 1 call' }));
  for (const text of ['TG 1', '1', 'Dispatch', 'Encrypted', 'Emergency', 'Last heard']) {
    expect(slot.getByText(text, { exact: true })).toBeTruthy();
  }
  expect(within(screen.getByRole('row', { name: 'Slot 2 call' })).getByText('TG 100')).toBeTruthy();
});

it('uses the active talkgroup and slot for trunked call controls', async () => {
  const command = vi.fn(async () => ({ id: 1, ok: true, status: 'queued' })) as unknown as ApiCommand;
  render(<ReceiverPanel command={command} />);
  act(() => {
    useReceiver.setState({ phase: 'Decoding' });
    receive({ type: 'status', seq: 1, available: true, protocol: 'P25p1', tunable: true, synctype: 0,
      trunking: true, trunk_tuned: true, message: null });
    receive({ type: 'call', seq: 2, slots: [{ slot: 1, state: 2, protocol_label: 'P25p2', kind: 2,
      tg_id: 100, src_id: 1001 }] });
  });
  const card = within(screen.getByRole('row', { name: 'Slot 2 call' }));
  await userEvent.click(card.getByRole('button', { name: 'Hold' }));
  await userEvent.click(card.getByRole('button', { name: 'Skip' }));
  await userEvent.click(card.getByRole('button', { name: 'Lock out' }));
  expect(command).toHaveBeenNthCalledWith(1, 'tg_hold_set', { value: 100 });
  expect(command).toHaveBeenNthCalledWith(2, 'skip_slot', { value: 1 });
  expect(command).toHaveBeenNthCalledWith(3, 'lockout_slot', { value: 1 });
  act(() => receive({ type: 'call', seq: 3, slots: [] }));
  expect(card.queryByRole('button', { name: 'Skip' })).toBeNull();
});

it('uses the current control channel for site identity', () => {
  render(<SystemPanel />);
  act(() => receive({ type: 'system', seq: 1, protocol: 'P25p1', synctype: 0, cc_freq_hz: 851037500,
    p25_neighbors: [{ freq_hz: 851037500, wacn: null, sysid: 659, rfss: 1, site: 7, current_cc: true }] }));
  const field = (name: string) => screen.getByText(name).nextElementSibling?.textContent;
  expect(field('RFSS')).toBe('1');
  expect(field('Site')).toBe('7');
  expect(field('System ID')).toBe('0x293');
  expect(screen.getByText('851.03750 MHz')).toBeTruthy();
});

it('shows the decoder identity for P25 and falls back to the neighbor table', () => {
  render(<SystemPanel />);
  const field = (name: string) => screen.getByText(name).nextElementSibling?.textContent;
  act(() => receive({ type: 'system', seq: 1, protocol: 'P25p1', synctype: 0,
    identity: { family: 2, system_type: 'p25_trunked', nac: 0xc7f, wacn: 0xbee00, sysid: 0xc7b, rfss: 1, site: 14 } }));
  expect(field('Type')).toBe('P25 trunked');
  expect(field('NAC')).toBe('0xC7F');
  expect(field('WACN')).toBe('BEE00');
  expect(field('System ID')).toBe('0xC7B');
  expect(field('RFSS')).toBe('1');
  expect(field('Site')).toBe('14');
  act(() => receive({ type: 'system', seq: 2, protocol: 'P25p1', synctype: 0,
    identity: { family: 2, system_type: null, nac: 0xc7f, wacn: null, sysid: null, rfss: null, site: null } }));
  expect(screen.queryByText('WACN')).toBeNull();
  expect(field('System ID')).toBe('—');
  expect(field('Site')).toBe('—');
});

it('shows DMR Tier III identity without P25 fields', () => {
  render(<SystemPanel />);
  const field = (name: string) => screen.getByText(name).nextElementSibling?.textContent;
  act(() => receive({ type: 'system', seq: 1, protocol: 'DMR', synctype: 10,
    identity: { family: 1, system_type: 'dmr_tier3', color_code: 1, dmr_net: 4, dmr_site: 2, dmr_t3_syscode: null,
      site_text: 'TIII Small · Net 5 · Site 3' } }));
  expect(field('Type')).toBe('DMR Tier III');
  expect(field('CC')).toBe('1');
  expect(field('Site')).toBe('2');
  expect(screen.queryByText('NAC')).toBeNull();
  expect(screen.queryByText('RFSS')).toBeNull();
  expect(screen.queryByText('Vendor')).toBeNull();
});

it('shows Net and Site numbers and the long site text once under the frequency', () => {
  render(<SystemPanel />);
  const text = 'TIII Large · Capacity Max · Net 1 · Site 48 · SYS 2130';
  act(() => receive({ type: 'system', seq: 1, protocol: 'DMR', synctype: 10,
    identity: { family: 1, system_type: 'dmr_tier3', capacity_max: true, color_code: 1, dmr_net: 1, dmr_site: 48,
      dmr_t3_syscode: 0x2130, site_text: text } }));
  expect(screen.getByText('Site').nextElementSibling?.textContent).toBe('48');
  expect(screen.getAllByText(text)).toHaveLength(1);
  expect(screen.getByText(text).getAttribute('title')).toBe(text);
  expect(screen.queryByText('Protocol')).toBeNull();
  expect(screen.getByText('SYS').nextElementSibling?.textContent).toBe('0x2130');
  const sync = screen.getByText('Sync').nextElementSibling!;
  expect(sync.textContent).toBe('+DMR');
  expect(sync.getAttribute('title')).toBe('+DMR BS DATA');
});

it('names the exact DMR trunking system and vendor', () => {
  const id = (extra: object) => ({ family: 1, system_type: 'dmr_tier3', ...extra }) as SystemIdentity;
  expect(systemTypeLabel(id({ dmr_t3_model: 1 }))).toBe('DMR Tier III · Small');
  expect(systemTypeLabel(id({ dmr_t3_model: 3, capacity_max: true }))).toBe('DMR Tier III · Capacity Max');
  expect(systemTypeLabel(id({ system_type: 'dmr_connect_plus' }))).toBe('DMR Connect Plus (Motorola)');
  expect(systemTypeLabel(id({ system_type: 'dmr_capacity_plus' }))).toBe('DMR Capacity Plus (Motorola)');
  expect(systemTypeLabel(id({ system_type: 'dmr_xpt' }))).toBe('DMR XPT (Hytera)');
  expect(systemTypeLabel(id({ system_type: 'dmr_xpt', dmr_brand: 'XPT' }))).toBe('DMR XPT (Hytera)');
  expect(systemTypeLabel(id({ system_type: 'dmr_connect_plus', dmr_brand: 'Con+' }))).toBe('DMR Con+ (Motorola)');
  expect(systemTypeLabel(id({ system_type: null }))).toBeUndefined();
  expect([0x10, 0x06, 0x68, 0x58, 0x2a, null].map(vendorLabel))
    .toEqual(['Motorola', 'Motorola', 'Hytera', 'Tait', 'FID 0x2A', undefined]);
});

it('shows the Vendor field for a DMR identity', () => {
  render(<SystemPanel />);
  act(() => receive({ type: 'system', seq: 1, protocol: 'DMR', synctype: 10,
    identity: { family: 1, system_type: 'dmr_connect_plus', dmr_vendor: 0x06 } }));
  expect(screen.getByText('Vendor').nextElementSibling?.textContent).toBe('Motorola');
  expect(screen.getByText('Type').nextElementSibling?.textContent).toBe('DMR Connect Plus (Motorola)');
});

it('hides clipping during replay and retains validated P25 state at EOF', () => {
  render(<SystemPanel />);
  act(() => {
    useReceiver.setState({ phase: 'Decoding' });
    receive({ type: 'call', seq: 1, slots: [{ slot: 0, state: 2, protocol_label: 'P25p1', tg_id: 1, src_id: 1,
      receive_kind: 3, receive_known: true, receive_value: 659 }] });
    receive({ type: 'system', seq: 2, protocol: 'P25p1', synctype: 0 });
    receive({ type: 'status', seq: 3, synctype: 0, available: true, protocol: 'P25p1', tunable: false,
      message: { text: 'Input Level CLIP 14.3%: lower source/input volume', expires: 1760000000 } });
  });
  expect(screen.queryByText(/Input Level CLIP/)).toBeNull();
  act(() => {
    receive({ type: 'system', seq: 4, synctype: -1 });
    receive({ type: 'status', seq: 5, synctype: -1, available: false, message: null });
    useReceiver.setState({ phase: 'Replay complete' });
  });
  for (const text of ['P25p1', '0x293', '+P25p1', 'Last known · Ended']) expect(screen.getByText(text)).toBeTruthy();
  expect(screen.queryByText('Searching')).toBeNull();
  act(startReceiver);
  expect(screen.queryByText('0x293')).toBeNull();
});

it('updates the same event row and filters by category', async () => {
  render(<ActivityPanel />);
  const row: ApiEventRow = { ring: '99999999999999999', slot: 0, push: 1, category: 2, source_id: 1, target_id: 1,
    src_str: '', tgt_str: '', event_time: 1760000000, sysid_string: 'P25_293', site_text: '', alias: '', text: '', gps: '', event: 'Voice call', internal: '' };
  act(() => {
    receive({ type: 'event', seq: 1, update: false, row });
    receive({ type: 'event', seq: 2, update: true, row: { ...row, alias: 'Dispatch' } });
    receive({ type: 'event', seq: 3, update: false, row: { ...row, push: 2, category: 3, event: 'Data packet' } });
  });
  const rows = () => within(screen.getByRole('table', { name: 'Event history' })).getAllByRole('row').slice(1);
  expect(rows()).toHaveLength(2);
  await userEvent.selectOptions(screen.getByLabelText('Event filter'), '2');
  expect(rows()).toHaveLength(1);
  expect(screen.getByText(/Dispatch/)).toBeTruthy();
  expect(screen.queryByText('Data packet')).toBeNull();
});

it('keeps the newest 500 decoder log lines and shows them in the decoder view', async () => {
  render(<ActivityPanel />);
  act(() => {
    appendLog(Array.from({ length: 600 }, (_, index) => `\x1b[32mline ${index}\x1b[0m`));
    appendLog(['', ' RFSS Status Broadcast SITE ID [00E]']);
  });
  expect(useReceiver.getState().log).toHaveLength(500);
  expect(useReceiver.getState().log[0]).toBe('line 101');
  await userEvent.selectOptions(screen.getByLabelText('Event filter'), 'decoder');
  const view = screen.getByLabelText('Decoder log');
  expect(view.textContent?.startsWith(' RFSS Status Broadcast SITE ID [00E]')).toBe(true);
  expect(view.textContent).not.toContain('\x1b');
  act(startReceiver);
  expect(useReceiver.getState().log).toHaveLength(0);
});

it('shows Tracking instead of Acquiring once auto-PPM has moved the tuner', () => {
  render(<QualityPanel ppmApplied={45} />);
  act(() => receive({ type: 'metrics', seq: 1, snr_db: 7, auto_ppm_enabled: true, auto_ppm_locked: false }));
  expect(screen.getByText('Tracking · +45 ppm')).toBeTruthy();
});

it('hints at the decoder log when only control traffic exists', async () => {
  render(<ActivityPanel />);
  act(() => appendLog(['TSBK IDEN', 'Network Status']));
  expect(screen.getByText(/No call events yet · 2 control messages in Decoder log/)).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Show decoder log' }));
  expect(screen.getByLabelText('Decoder log')).toBeTruthy();
});

it('keeps the plots setting on by default and remembers turning it off', async () => {
  expect(loadPlots()).toBe(true);
  function Toggle() {
    const [on, setOn] = usePlotsSetting();
    return <button type="button" aria-pressed={on} onClick={() => setOn(!on)}>Plots</button>;
  }
  render(<Toggle />);
  await userEvent.click(screen.getByRole('button', { name: 'Plots' }));
  expect(localStorage.getItem(plotsKey)).toBe('off');
  expect(loadPlots()).toBe(false);
  cleanup();
  render(<Toggle />);
  expect(screen.getByRole('button', { name: 'Plots' }).getAttribute('aria-pressed')).toBe('false');
});

it('updates audio gain and mute and displays buffer counters', async () => {
  const audio: EngineAudio = { attach: vi.fn(), detach: vi.fn(), volume: 1, muted: false, ringFill: 0,
    diagnostics: () => ({ stats: audio.stats, gaps: [], missingPcmFrames: 0, estimatedUnderrunFrames: 0 }),
    stats: { writtenFrames: 10, underrunFrames: 7, overrunFrames: 5, playedFrames: 3, drained: true } };
  render(<AudioPanel audio={audio} error="" />);
  fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '0.25' } });
  await userEvent.click(screen.getByRole('switch', { name: 'Mute' }));
  expect(audio.volume).toBe(0.25);
  expect(audio.muted).toBe(true);
  expect(screen.getByText('7')).toBeTruthy();
  expect(screen.getByText('5')).toBeTruthy();
  expect(screen.getByText('Drained')).toBeTruthy();
});
