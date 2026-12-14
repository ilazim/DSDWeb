// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes, type EngineInput, type VoiceMode } from '@dsdweb/engine';
import { BridgeInput, defaultBridgeUrl, detectInputCapabilities, openMicrophone, RtlSdrInput, type MicrophoneInput } from '@dsdweb/inputs';
import { useEffect, useState } from 'react';
import { MicrophoneControls, RadioControls } from './live-source-controls';
import { loadRadioSettings, saveRadioSettings } from './radio-settings';
import { BridgeSourceFields } from './bridge-source-fields';

const sources = [
  { id: 'wav', label: 'WAV file', files: [{ label: 'WAV file', accept: '.wav,audio/wav' }] },
  { id: 'iq', label: 'I/Q replay', files: [{ label: 'I/Q sidecar', accept: '.json,application/json' }, { label: 'I/Q data' }] },
  { id: 'microphone', label: 'Microphone' },
  { id: 'rtl-sdr', label: 'RTL-SDR' },
  { id: 'bridge', label: 'Network bridge' },
] as const;

type SourceId = (typeof sources)[number]['id'];
type ReadInput = () => Promise<EngineInput>;
type LiveInput = MicrophoneInput | RtlSdrInput | BridgeInput;

function FileField({ label, accept, file, disabled, onChange }: {
  label: string; accept?: string; file?: File; disabled: boolean; onChange(file: File): void;
}) {
  const [dragging, setDragging] = useState(false);
  return (
    <label className="file-zone" data-dragging={dragging && !disabled} data-disabled={disabled}
      onDragOver={(event) => { event.preventDefault(); setDragging(!disabled); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        const dropped = event.dataTransfer.files[0];
        if (!disabled && dropped) onChange(dropped);
      }}>
      <input type="file" className="sr-only" aria-label={label} accept={accept} disabled={disabled}
        onChange={(event) => {
          const selected = event.currentTarget.files?.[0];
          if (selected) onChange(selected);
          event.currentTarget.value = '';
        }} />
      <span className="file-icon" aria-hidden="true">↑</span>
      <span className="min-w-0">
        <strong className="block wrap-anywhere">{file?.name ?? `Choose ${label}`}</strong>
        <span className="muted text-xs">{file ? `${(file.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KiB · click to replace` : 'or drop it here'}</span>
      </span>
    </label>
  );
}

export function SourcePanel({ busy, stopping, running = false, live, onStart, onStop }: {
  busy: boolean; stopping: boolean; running?: boolean; live?: LiveInput;
  onStart(read: ReadInput, mode: VoiceMode, connect?: () => Promise<LiveInput>): void; onStop(): void;
}) {
  const [source, setSource] = useState<SourceId>('wav');
  const [mode, setMode] = useState<VoiceMode>('auto');
  const [files, setFiles] = useState<Record<string, File>>({});
  const [capabilities] = useState(detectInputCapabilities);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState('');
  const [inverted, setInverted] = useState(false);
  const [radios, setRadios] = useState<Awaited<ReturnType<typeof RtlSdrInput.getDevices>>>([]);
  const [radioId, setRadioId] = useState<string>();
  const [settings, setSettings] = useState(loadRadioSettings);
  const [bridgeUrl, setBridgeUrl] = useState(defaultBridgeUrl);
  const [bridgeToken, setBridgeToken] = useState('');
  const [bridgeFrequency, setBridgeFrequency] = useState(() => String(settings.frequencyHz / 1e6));
  const isLive = source === 'microphone' || source === 'rtl-sdr' || source === 'bridge';
  const iqCapable = source === 'iq' || source === 'rtl-sdr' || source === 'bridge';
  const mic = live?.kind === 'microphone' ? live : undefined;
  const radio = live?.kind === 'rtl-sdr' ? live : undefined;
  const micAvailable = capabilities.getUserMedia && capabilities.crossOriginIsolated;
  const radioAvailable = capabilities.webUsb && capabilities.crossOriginIsolated;
  const activeSource = sources.find((option) => option.id === source && 'files' in option);
  const fields = activeSource && 'files' in activeSource ? activeSource.files : [];
  const ready = capabilities.crossOriginIsolated && (source === 'microphone' ? micAvailable : source === 'rtl-sdr' ? radioAvailable
    : source === 'bridge' ? Boolean(bridgeToken.trim() && bridgeUrl.trim())
    : fields.length > 0 && fields.every(({ label }) => Boolean(files[label])));

  useEffect(() => {
    if (source !== 'microphone' || !micAvailable) return;
    let canceled = false;
    const devices = navigator.mediaDevices;
    const refresh = () => { void devices.enumerateDevices().then((items) => {
      if (!canceled) setMicrophones(items.filter((item) => item.kind === 'audioinput' && item.deviceId && item.deviceId !== 'default'));
    }).catch(() => {}); };
    refresh();
    devices.addEventListener('devicechange', refresh);
    return () => { canceled = true; devices.removeEventListener('devicechange', refresh); };
  }, [source, micAvailable, mic]);

  useEffect(() => {
    if (source !== 'rtl-sdr' || !radioAvailable) return;
    let canceled = false;
    const usb = (navigator as Navigator & { usb: EventTarget }).usb;
    const refresh = () => { void RtlSdrInput.getDevices().then((devices) => {
      if (!canceled) setRadios(devices);
    }).catch(() => {}); };
    refresh();
    usb.addEventListener('connect', refresh);
    usb.addEventListener('disconnect', refresh);
    return () => { canceled = true; usb.removeEventListener('connect', refresh); usb.removeEventListener('disconnect', refresh); };
  }, [source, radioAvailable, radio]);

  const selectedRadio = radios.find((device, i) => (device.serialNumber ?? `device-${i}`) === radioId);
  const selectedMic = microphones.some((device) => device.deviceId === micId) ? micId : '';

  async function connect(): Promise<LiveInput> {
    if (source === 'bridge') return BridgeInput.connect(bridgeToken, { url: bridgeUrl.trim(),
      settings: { ...settings, frequencyHz: Math.round(Number(bridgeFrequency) * 1e6) } });
    if (source === 'rtl-sdr') return selectedRadio ? new RtlSdrInput(selectedRadio, settings) : RtlSdrInput.connect(settings);
    const microphone = await openMicrophone(selectedMic || undefined);
    microphone.inverted = inverted;
    return microphone;
  }

  async function readInput(): Promise<EngineInput> {
    if (source === 'wav') return { kind: 'wav', data: new Uint8Array(await files['WAV file'].arrayBuffer()) };
    const [sidecar, data] = await Promise.all([files['I/Q sidecar'].text(), files['I/Q data'].arrayBuffer()]);
    const metadata: unknown = JSON.parse(sidecar);
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new Error('The I/Q sidecar must be a JSON object.');
    }
    return { kind: 'iq', data: new Uint8Array(data), sidecar };
  }

  return (
    <section className="panel" aria-labelledby="source-title">
      <div className="section-index">01 / INPUT</div>
      <h2 id="source-title">Source</h2>
      {(capabilities.browser === 'other' || !capabilities.webUsb || !capabilities.crossOriginIsolated) && (
        <ul className="notice mt-3 text-xs" aria-label="Input capabilities">
          {capabilities.browser === 'other' && <li>Unsupported browser. Use Chrome or Edge for live input.</li>}
          {!capabilities.webUsb && <li>WebUSB unavailable. RTL-SDR requires WebUSB.</li>}
          {!capabilities.crossOriginIsolated && <li>Cross-origin isolation is required to decode.</li>}
        </ul>
      )}
      <form className="mt-5 grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) {
          if (isLive) onStart(readInput, mode, connect);
          else onStart(readInput, mode);
        }
      }}>
        <label className="field">Input source
          <select value={source} disabled={busy} onChange={(event) => {
            const next = event.target.value as SourceId;
            setSource(next);
            if ((next === 'wav' || next === 'microphone') && mode === 'tetra') setMode('auto');
          }}>
            {sources.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        {fields.map((field) => <FileField key={field.label} label={field.label} accept={'accept' in field ? field.accept : undefined}
          disabled={busy} file={files[field.label]} onChange={(file) => setFiles((previous) => ({ ...previous, [field.label]: file }))} />)}
        {source === 'microphone' && <>
          <label className="field">Microphone device
            <select value={selectedMic} onChange={(event) => setMicId(event.target.value)} disabled={busy || !micAvailable}>
              <option value="">System default</option>
              {microphones.map((device, i) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${i + 1}`}</option>)}
            </select>
          </label>
          {!micAvailable && <p className="muted text-xs">Microphone access requires a secure, cross-origin-isolated page with media capture support.</p>}
          <MicrophoneControls input={mic} inverted={inverted} setInverted={(value) => {
            setInverted(value);
            if (mic) mic.inverted = value;
          }} />
        </>}
        {source === 'rtl-sdr' && <>
          <label className="field">RTL-SDR device
            <select aria-label="RTL-SDR device" value={selectedRadio ? radioId : ''} onChange={(event) => setRadioId(event.target.value)} disabled={busy || !radioAvailable}>
              <option value="">Request a device…</option>
              {radios.map((device, i) => <option key={`${device.serialNumber}:${i}`} value={device.serialNumber ?? `device-${i}`}>
                {device.productName || 'RTL-SDR'}{device.serialNumber ? ` · ${device.serialNumber}` : ` ${i + 1}`}
              </option>)}
            </select>
          </label>
          <RadioControls settings={settings} input={radio} busy={busy} running={running} onChange={(next) => {
            setSettings(next);
            saveRadioSettings(next);
          }} />
        </>}
        {source === 'bridge' && <BridgeSourceFields url={bridgeUrl} token={bridgeToken} setUrl={setBridgeUrl}
          setToken={setBridgeToken} busy={busy} input={running && live?.kind === 'bridge' ? live : undefined}
          frequency={bridgeFrequency} setFrequency={setBridgeFrequency} />}
        <label className="field">Decode mode
          <select value={mode} disabled={busy} onChange={(event) => setMode(event.target.value as VoiceMode)}>
            {Object.entries(voiceModes).map(([id, preset]) => (
              <option key={id} value={id} disabled={'requiresIq' in preset && !iqCapable}>
                {preset.label}{'requiresIq' in preset && !iqCapable ? ' (I/Q only)' : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-1 grid grid-cols-[1fr_auto] gap-2">
          <button className="button primary" type="submit" disabled={busy || !ready}>{isLive ? 'Connect' : 'Start decode'}</button>
          <button className="button" type="button" data-stop disabled={!busy || stopping} onClick={onStop}>Stop</button>
        </div>
      </form>
    </section>
  );
}
