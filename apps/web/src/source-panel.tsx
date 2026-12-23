// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes, type EngineInput, type VoiceMode } from '@dsdweb/engine';
import { BridgeInput, defaultBridgeUrl, detectInputCapabilities, openMicrophone, RtlSdrInput, type MicrophoneInput } from '@dsdweb/inputs';
import { useEffect, useState } from 'react';
import { MicrophoneControls, RadioControls } from './live-source-controls';
import { Head, Row } from './ui';
import { loadRadioSettings, radioSettingsEvent, saveRadioSettings } from './radio-settings';
import { BridgeSourceFields } from './bridge-source-fields';
import { supportsReceiverLanes, type SpanDecodeOptions } from './receiver-lanes';
import { spanOptions, type RemoteSource } from './replay';

const sources = [
  { id: 'wav', label: 'WAV file', files: [{ label: 'WAV file', short: 'File', accept: '.wav,audio/wav' }] },
  { id: 'iq', label: 'I/Q replay', files: [{ label: 'I/Q sidecar', short: 'Sidecar', accept: '.json,application/json' }, { label: 'I/Q data', short: 'Data' }] },
  { id: 'microphone', label: 'Microphone' },
  { id: 'rtl-sdr', label: 'RTL-SDR' },
  { id: 'bridge', label: 'Network bridge' },
] as const;

type SourceId = (typeof sources)[number]['id'];
type ReadInput = () => Promise<EngineInput>;
type LiveInput = MicrophoneInput | RtlSdrInput | BridgeInput;

function FileField({ label, short, accept, file, disabled, onChange }: {
  label: string; short: string; accept?: string; file?: File; disabled: boolean; onChange(file: File): void;
}) {
  const [dragging, setDragging] = useState(false);
  return (
    <div className="kv">
      <span className="k">{short}</span>
      <label className="file" data-dragging={dragging && !disabled} data-disabled={disabled} data-loaded={Boolean(file)}
        title={file ? `${file.name} · ${(file.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KiB` : undefined}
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
        <span>{file?.name ?? `Choose ${label}`}</span>
      </label>
    </div>
  );
}

/** What the top and status bars show about the selected input. */
export interface SourceInfo {
  input: string; device?: string; frequencyHz?: number; sampleRate?: number; gainDb?: number | null; ppm?: number; autoPpm?: boolean; sampleRateKnown: boolean;
}

export function SourcePanel({ busy, stopping, running = false, recovering = false, live, onStart, onStop, onInfo, receiver, decode }: {
  busy: boolean; stopping: boolean; running?: boolean; recovering?: boolean; live?: LiveInput;
  onStart(read: ReadInput, mode: VoiceMode, connect?: () => Promise<LiveInput>, span?: SpanDecodeOptions): void; onStop(): void;
  onInfo?(info: SourceInfo): void;
  receiver?: string;
  decode?: { mode: VoiceMode; setMode(mode: VoiceMode): void; setRemoteSource(source: RemoteSource | undefined): void;
    simultaneous: boolean; setSimultaneous(enabled: boolean): void;
    modulation: 'c4fm' | 'cqpsk'; setModulation(value: 'c4fm' | 'cqpsk'): void };
}) {
  const titleId = receiver ? `source-title-${receiver}` : 'source-title';
  const [source, setSource] = useState<SourceId>('wav');
  const [localModulation, setLocalModulation] = useState<'c4fm' | 'cqpsk'>('c4fm');
  const [localSpan, setLocalSpan] = useState(false);
  const modulation = decode?.modulation ?? localModulation;
  const setModulation = decode?.setModulation ?? setLocalModulation;
  const spanMode = decode?.simultaneous ?? localSpan;
  const setSpanMode = decode?.setSimultaneous ?? setLocalSpan;
  const [localMode, setLocalMode] = useState<VoiceMode>('auto');
  const mode = decode?.mode ?? localMode;
  const setMode = decode?.setMode ?? setLocalMode;
  const [armed, setArmed] = useState(false);
  const [files, setFiles] = useState<Record<string, File>>({});
  const [capabilities] = useState(detectInputCapabilities);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState('');
  const [inverted, setInverted] = useState(false);
  const [radios, setRadios] = useState<Awaited<ReturnType<typeof RtlSdrInput.getDevices>>>([]);
  const [radioId, setRadioId] = useState<string>();
  const [settings, setSettings] = useState(loadRadioSettings);
  useEffect(() => {
    if (receiver) return;
    const refresh = () => setSettings(loadRadioSettings());
    window.addEventListener(radioSettingsEvent, refresh);
    return () => window.removeEventListener(radioSettingsEvent, refresh);
  }, [receiver]);
  const [bridgeUrl, setBridgeUrl] = useState(defaultBridgeUrl);
  const [bridgeToken, setBridgeToken] = useState('');
  const [bridgeFrequency, setBridgeFrequency] = useState(() => String(settings.frequencyHz / 1e6));
  const isLive = source === 'microphone' || source === 'rtl-sdr' || source === 'bridge';
  const iqCapable = source === 'iq' || source === 'rtl-sdr' || source === 'bridge';
  const mic = live?.kind === 'microphone' ? live : undefined;
  const radio = live?.kind === 'rtl-sdr' ? live : undefined;
  const canUseSpan = !receiver && source === 'rtl-sdr' && supportsReceiverLanes(mode);
  const simultaneous = canUseSpan && spanMode;
  const captureSettings = (span: boolean) => span ? { ...settings, inband: true, autoPpm: false } : settings;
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
  const radioDevice = radio?.device as Partial<USBDevice> | undefined;
  const canArm = ready && (source === 'wav' || source === 'iq' || (source === 'rtl-sdr' && !!selectedRadio?.serialNumber));
  const deviceName = radioDevice ? [radioDevice.productName || 'RTL-SDR', radioDevice.serialNumber].filter(Boolean).join(' ') : undefined;
  const tuneHz = source === 'rtl-sdr' ? settings.frequencyHz
    : source === 'bridge' && Number(bridgeFrequency) > 0 ? Math.round(Number(bridgeFrequency) * 1e6) : undefined;

  useEffect(() => {
    onInfo?.({ input: sources.find((item) => item.id === source)?.label ?? source, device: deviceName, frequencyHz: tuneHz,
      sampleRate: source === 'rtl-sdr' ? settings.sampleRate : undefined, sampleRateKnown: source === 'rtl-sdr',
      gainDb: source === 'rtl-sdr' || source === 'bridge' ? settings.gainDb : undefined,
      ppm: source === 'rtl-sdr' || source === 'bridge' ? settings.ppm : undefined,
      autoPpm: source === 'rtl-sdr' || source === 'bridge' ? settings.autoPpm : undefined });
  }, [onInfo, source, deviceName, tuneHz, settings.sampleRate, settings.gainDb, settings.ppm, settings.autoPpm]);

  async function connect(): Promise<LiveInput> {
    if (source === 'bridge') return BridgeInput.connect(bridgeToken, { url: bridgeUrl.trim(),
      settings: { ...settings, frequencyHz: Math.round(Number(bridgeFrequency) * 1e6) } });
    if (source === 'rtl-sdr') {
      const configured = captureSettings(simultaneous);
      return selectedRadio ? new RtlSdrInput(selectedRadio, configured) : RtlSdrInput.connect(configured);
    }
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

  function disarm() {
    if (!armed) return;
    decode?.setRemoteSource(undefined);
    setArmed(false);
  }

  function arm() {
    if (!decode || !canArm) return;
    if (source === 'wav' || source === 'iq') {
      decode.setRemoteSource({ kind: source, read: readInput });
    } else if (source === 'rtl-sdr' && selectedRadio?.serialNumber) {
      const serial = selectedRadio.serialNumber;
      decode.setRemoteSource({ kind: source, read: readInput, async connect(span = false) {
        const devices = (await RtlSdrInput.getDevices()).filter((item) => item.serialNumber === serial);
        if (devices.length !== 1) throw new Error('The authorized RTL-SDR is unavailable or ambiguous.');
        return new RtlSdrInput(devices[0], captureSettings(span));
      } });
    } else return;
    setArmed(true);
  }

  return (
    <section aria-labelledby={titleId}>
      <Head title="Source" id={titleId} />
      {(capabilities.browser === 'other' || !capabilities.webUsb || !capabilities.crossOriginIsolated) && (
        <div className="alert"><ul aria-label="Input capabilities">
          {capabilities.browser === 'other' && <li>Unsupported browser. Use Chrome or Edge for live input.</li>}
          {!capabilities.webUsb && <li>WebUSB unavailable. RTL-SDR requires WebUSB.</li>}
          {!capabilities.crossOriginIsolated && <li>Cross-origin isolation is required to decode.</li>}
        </ul></div>
      )}
      <form id={receiver ? `source-form-${receiver}` : 'source-form'} onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) {
          if (isLive) onStart(readInput, mode, connect, spanOptions(mode, simultaneous, modulation));
          else onStart(readInput, mode);
        }
      }}>
        <Row label="Input">
          <select aria-label="Input source" value={source} disabled={busy} onChange={(event) => {
            const next = event.target.value as SourceId;
            disarm();
            setSource(next);
            if ((next === 'wav' || next === 'microphone') && mode === 'tetra') setMode('auto');
          }}>
            {sources.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </Row>
        {fields.map((field) => <FileField key={field.label} label={field.label} short={field.short}
          accept={'accept' in field ? field.accept : undefined} disabled={busy} file={files[field.label]}
          onChange={(file) => { disarm(); setFiles((previous) => ({ ...previous, [field.label]: file })); }} />)}
        {source === 'microphone' && <>
          <Row label="Device">
            <select aria-label="Microphone device" value={selectedMic} onChange={(event) => setMicId(event.target.value)} disabled={busy || !micAvailable}>
              <option value="">System default</option>
              {microphones.map((device, i) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${i + 1}`}</option>)}
            </select>
          </Row>
          {!micAvailable && <p className="note">Needs a secure, cross-origin-isolated page with media capture.</p>}
          <MicrophoneControls input={mic} inverted={inverted} setInverted={(value) => {
            setInverted(value);
            if (mic) mic.inverted = value;
          }} />
        </>}
        {source === 'rtl-sdr' && <>
          <Row label="Device">
            <select aria-label="RTL-SDR device" value={selectedRadio ? radioId : ''} onChange={(event) => { disarm(); setRadioId(event.target.value); }} disabled={busy || !radioAvailable}>
              <option value="">Request a device…</option>
              {radios.map((device, i) => <option key={`${device.serialNumber}:${i}`} value={device.serialNumber ?? `device-${i}`}>
                {device.productName || 'RTL-SDR'}{device.serialNumber ? ` · ${device.serialNumber}` : ` ${i + 1}`}
              </option>)}
            </select>
          </Row>
          <RadioControls settings={settings} input={radio} busy={busy} running={running} fixedCapture={simultaneous} onChange={(next) => {
            disarm();
            const saved = simultaneous ? { ...next, inband: settings.inband, autoPpm: settings.autoPpm } : next;
            setSettings(saved);
            if (!receiver) saveRadioSettings(saved);
          }} />
        </>}
        {source === 'bridge' && <BridgeSourceFields url={bridgeUrl} token={bridgeToken} setUrl={setBridgeUrl}
          setToken={setBridgeToken} busy={busy} input={running && live?.kind === 'bridge' ? live : undefined}
          frequency={bridgeFrequency} setFrequency={setBridgeFrequency} />}
        <div className="btns">
          <button className="btn go" type="submit" disabled={busy || !ready}>{isLive ? 'Connect' : 'Start decode'}</button>
          <button className="btn" type="button" data-stop disabled={!busy || stopping} onClick={onStop}>Stop</button>
        </div>
        <Head title="Decode" />
        {decode && <>
          <Row label="Remote start"><span className="check">
            <input type="checkbox" aria-label="Allow remote start and mode changes" checked={armed} disabled={!armed && (!canArm || busy)}
              onChange={(event) => { if (event.target.checked) arm(); else disarm(); }} />{armed ? 'Allowed' : 'Off'}
          </span></Row>
          {!canArm && !armed && <p className="note">Remote start needs host-selected replay files or an already authorized RTL-SDR with a serial number.</p>}
        </>}
        <Row label="Mode">
          <select aria-label="Decode mode" value={mode} disabled={busy && !recovering} onChange={(event) => {
            if (recovering) onStop();
            setMode(event.target.value as VoiceMode);
          }}>
            {Object.entries(voiceModes).map(([id, preset]) => (
              <option key={id} value={id} disabled={'requiresIq' in preset && !iqCapable}>
                {preset.label}{'requiresIq' in preset && !iqCapable ? ' (I/Q only)' : ''}
              </option>
            ))}
          </select>
        </Row>
        {canUseSpan && <Row label="Simultaneous trunking">
          <input type="checkbox" aria-label="Simultaneous trunking" checked={spanMode} disabled={busy}
            onChange={event => setSpanMode(event.target.checked)} />
        </Row>}
        {simultaneous && <p className="note">Tune to the control channel before connecting. This mode keeps the tuner fixed and uses manual PPM correction.</p>}
        {simultaneous && mode === 'p25-phase1' && <Row label="P25 modulation">
          <select aria-label="P25 modulation" value={modulation} disabled={busy}
            onChange={event => setModulation(event.target.value === 'cqpsk' ? 'cqpsk' : 'c4fm')}>
            <option value="c4fm">C4FM</option><option value="cqpsk">CQPSK / simulcast</option>
          </select>
        </Row>}
      </form>
    </section>
  );
}
