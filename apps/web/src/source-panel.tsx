// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes, type EngineInput, type VoiceMode } from '@dsdweb/engine';
import { BridgeInput, defaultBridgeUrl, detectInputCapabilities, openMicrophone, RtlSdrInput, type MicrophoneInput } from '@dsdweb/inputs';
import { planFixedSpan } from '@dsdweb/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MicrophoneControls, RadioControls } from './live-source-controls';
import { Head, mhz, Row } from './ui';
import { loadRadioSettings, radioSettingsEvent, saveRadioSettings } from './radio-settings';
import { BridgeSourceFields } from './bridge-source-fields';
import { supportsReceiverLanes, type SpanDecodeOptions } from './receiver-lanes';
import type { RemoteSource } from './replay';
import type { MultiVfoOptions } from './multi-vfo';

const sources = [
  { id: 'wav', label: 'WAV file', files: [{ label: 'WAV file', short: 'File', accept: '.wav,audio/wav' }] },
  { id: 'iq', label: 'I/Q replay', files: [{ label: 'I/Q sidecar', short: 'Sidecar', accept: '.json,application/json' }, { label: 'I/Q data', short: 'Data' }] },
  { id: 'microphone', label: 'Microphone' },
  { id: 'rtl-sdr', label: 'RTL-SDR' },
  { id: 'rtl-sdr-multi-vfo', label: 'RTL-SDR Multi-VFO' },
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

export function SourcePanel({ busy, stopping, running = false, recovering = false, live, onStart, onStartVfo, onStop, onInfo, receiver, decode }: {
  busy: boolean; stopping: boolean; running?: boolean; recovering?: boolean; live?: LiveInput;
  onStart(read: ReadInput, mode: VoiceMode, connect?: () => Promise<LiveInput>, span?: SpanDecodeOptions): void; onStop(): void;
  onStartVfo?(connect: () => Promise<RtlSdrInput>, options: MultiVfoOptions): void;
  onInfo?(info: SourceInfo): void;
  receiver?: string;
  decode?: { mode: VoiceMode; setMode(mode: VoiceMode): void; setRemoteSource(source: RemoteSource | undefined): void };
}) {
  const titleId = receiver ? `source-title-${receiver}` : 'source-title';
  const [source, setSource] = useState<SourceId>('wav');
  const [modulation, setModulation] = useState<'c4fm' | 'cqpsk'>('c4fm');
  const [spanMode, setSpanMode] = useState(false);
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
  const [vfoRadio, setVfoRadio] = useState<typeof settings>();
  const [vfos, setVfos] = useState([{ id: 1, mhz: '' }]);
  const nextVfoId = useRef(2);
  const multiVfo = source === 'rtl-sdr-multi-vfo';
  const usesRadio = source === 'rtl-sdr' || multiVfo;
  const radioSettings = multiVfo ? vfoRadio ?? settings : settings;
  const vfoPlan = useMemo<{ options?: MultiVfoOptions; error?: string }>(() => {
    if (!multiVfo) return {};
    const frequencies = vfos.map(({ mhz }) => {
      const value = mhz.trim();
      return /^\d+(?:\.\d{0,6})?$/.test(value) ? Math.round(Number(value) * 1e6) : NaN;
    });
    try { return { options: { frequencies, plan: planFixedSpan(frequencies) } }; }
    catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }, [multiVfo, vfos]);
  useEffect(() => {
    if (receiver) return;
    const refresh = () => setSettings(loadRadioSettings());
    window.addEventListener(radioSettingsEvent, refresh);
    return () => window.removeEventListener(radioSettingsEvent, refresh);
  }, [receiver]);
  const [bridgeUrl, setBridgeUrl] = useState(defaultBridgeUrl);
  const [bridgeToken, setBridgeToken] = useState('');
  const [bridgeFrequency, setBridgeFrequency] = useState(() => String(settings.frequencyHz / 1e6));
  const isLive = source === 'microphone' || usesRadio || source === 'bridge';
  const iqCapable = source === 'iq' || source === 'rtl-sdr' || source === 'bridge';
  const mic = live?.kind === 'microphone' ? live : undefined;
  const radio = live?.kind === 'rtl-sdr' ? live : undefined;
  const canUseSpan = !receiver && source === 'rtl-sdr' && supportsReceiverLanes(mode);
  const simultaneous = canUseSpan && spanMode;
  const micAvailable = capabilities.getUserMedia && capabilities.crossOriginIsolated;
  const radioAvailable = capabilities.webUsb && capabilities.crossOriginIsolated;
  const activeSource = sources.find((option) => option.id === source && 'files' in option);
  const fields = activeSource && 'files' in activeSource ? activeSource.files : [];
  const ready = capabilities.crossOriginIsolated && (source === 'microphone' ? micAvailable : usesRadio ? radioAvailable && (!multiVfo || !!vfoPlan.options)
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
    if (!usesRadio || !radioAvailable) return;
    let canceled = false;
    const usb = (navigator as Navigator & { usb: EventTarget }).usb;
    const refresh = () => { void RtlSdrInput.getDevices().then((devices) => {
      if (!canceled) setRadios(devices);
    }).catch(() => {}); };
    refresh();
    usb.addEventListener('connect', refresh);
    usb.addEventListener('disconnect', refresh);
    return () => { canceled = true; usb.removeEventListener('connect', refresh); usb.removeEventListener('disconnect', refresh); };
  }, [usesRadio, radioAvailable, radio]);

  const selectedRadio = radios.find((device, i) => (device.serialNumber ?? `device-${i}`) === radioId);
  const selectedMic = microphones.some((device) => device.deviceId === micId) ? micId : '';
  const radioDevice = radio?.device as Partial<USBDevice> | undefined;
  const canArm = ready && (source === 'wav' || source === 'iq' || (source === 'rtl-sdr' && !!selectedRadio?.serialNumber));
  const deviceName = radioDevice ? [radioDevice.productName || 'RTL-SDR', radioDevice.serialNumber].filter(Boolean).join(' ') : undefined;
  const tuneHz = multiVfo ? vfoPlan.options?.plan.tunerHz : source === 'rtl-sdr' ? settings.frequencyHz
    : source === 'bridge' && Number(bridgeFrequency) > 0 ? Math.round(Number(bridgeFrequency) * 1e6) : undefined;
  const sampleRate = multiVfo ? vfoPlan.options?.plan.rateHz : usesRadio ? settings.sampleRate : undefined;

  useEffect(() => {
    onInfo?.({ input: sources.find((item) => item.id === source)?.label ?? source, device: deviceName, frequencyHz: tuneHz,
      sampleRate, sampleRateKnown: sampleRate !== undefined,
      gainDb: usesRadio || source === 'bridge' ? radioSettings.gainDb : undefined,
      ppm: usesRadio || source === 'bridge' ? radioSettings.ppm : undefined,
      autoPpm: multiVfo ? false : usesRadio || source === 'bridge' ? settings.autoPpm : undefined });
  }, [onInfo, source, deviceName, tuneHz, sampleRate, radioSettings.gainDb, radioSettings.ppm, settings.autoPpm, usesRadio, multiVfo]);

  function connectRadio(configured: typeof settings) {
    return selectedRadio ? Promise.resolve(new RtlSdrInput(selectedRadio, configured)) : RtlSdrInput.connect(configured);
  }

  async function connect(): Promise<LiveInput> {
    if (source === 'bridge') return BridgeInput.connect(bridgeToken, { url: bridgeUrl.trim(),
      settings: { ...settings, frequencyHz: Math.round(Number(bridgeFrequency) * 1e6) } });
    if (source === 'rtl-sdr') {
      const configured = simultaneous ? { ...settings, inband: true, autoPpm: false } : settings;
      return connectRadio(configured);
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
      decode.setRemoteSource({ kind: source, read: readInput, async connect() {
        const devices = (await RtlSdrInput.getDevices()).filter((item) => item.serialNumber === serial);
        if (devices.length !== 1) throw new Error('The authorized RTL-SDR is unavailable or ambiguous.');
        return new RtlSdrInput(devices[0], settings);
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
          if (multiVfo) {
            const options = vfoPlan.options;
            if (options) onStartVfo?.(() => connectRadio({ ...radioSettings, frequencyHz: options.plan.tunerHz,
              sampleRate: options.plan.rateHz, autoPpm: false }), options);
          } else if (isLive) onStart(readInput, mode, connect, simultaneous
            ? { modulation: mode === 'p25-phase2' ? 'cqpsk' : mode === 'p25-phase1' ? modulation : undefined } : undefined);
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
            {sources.filter(item => item.id !== 'rtl-sdr-multi-vfo' || onStartVfo).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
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
        {usesRadio && <>
          <Row label="Device">
            <select aria-label="RTL-SDR device" value={selectedRadio ? radioId : ''} onChange={(event) => { disarm(); setRadioId(event.target.value); }} disabled={busy || !radioAvailable}>
              <option value="">Request a device…</option>
              {radios.map((device, i) => <option key={`${device.serialNumber}:${i}`} value={device.serialNumber ?? `device-${i}`}>
                {device.productName || 'RTL-SDR'}{device.serialNumber ? ` · ${device.serialNumber}` : ` ${i + 1}`}
              </option>)}
            </select>
          </Row>
          <RadioControls settings={radioSettings} input={radio} busy={busy} running={running && !multiVfo}
            fixedCapture={simultaneous || multiVfo} autoSpan={multiVfo} onChange={(next) => {
              if (multiVfo) { setVfoRadio(next); return; }
              disarm();
              const saved = simultaneous ? { ...next, inband: settings.inband, autoPpm: settings.autoPpm } : next;
              setSettings(saved);
              if (!receiver) saveRadioSettings(saved);
            }} />
        </>}
        {multiVfo && <>
          <Head title="VFO frequencies" />
          <p className="note">Conventional DMR. Stop before editing frequencies or radio settings.</p>
          {vfos.map((row, index) => <div className="kv" key={row.id}>
            <span className="k">VFO {index + 1}</span>
            <span className="flex items-center gap-2">
              <input type="text" className="min-w-0" aria-label={`VFO ${index + 1} frequency (MHz)`} inputMode="decimal"
                placeholder="MHz" value={row.mhz} disabled={busy}
                onChange={event => {
                  const value = event.currentTarget.value;
                  setVfos(previous => previous.map(item => item.id === row.id ? { ...item, mhz: value } : item));
                }} />
              <button className="btn small" type="button" aria-label={`Remove VFO ${index + 1}`} disabled={busy}
                onClick={() => setVfos(previous => previous.filter(item => item.id !== row.id))}>Remove</button>
            </span>
          </div>)}
          <div className="btns single"><button type="button" className="btn" disabled={busy} onClick={() => {
            const id = nextVfoId.current++;
            setVfos(previous => [...previous, { id, mhz: '' }]);
          }}>Add VFO</button></div>
          {vfoPlan.options && <p className="note">Planned center <b>{mhz(vfoPlan.options.plan.tunerHz, 6)} MHz</b> · {vfoPlan.options.plan.rateHz / 1e6} MS/s</p>}
          {vfoPlan.error && <p className="note">{vfoPlan.error}</p>}
        </>}
        {source === 'bridge' && <BridgeSourceFields url={bridgeUrl} token={bridgeToken} setUrl={setBridgeUrl}
          setToken={setBridgeToken} busy={busy} input={running && live?.kind === 'bridge' ? live : undefined}
          frequency={bridgeFrequency} setFrequency={setBridgeFrequency} />}
        <div className="btns">
          <button className="btn go" type="submit" disabled={busy || !ready}>{isLive ? 'Connect' : 'Start decode'}</button>
          <button className="btn" type="button" data-stop disabled={!busy || stopping} onClick={onStop}>Stop</button>
        </div>
        {!multiVfo && <>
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
        </>}
      </form>
    </section>
  );
}
