// SPDX-License-Identifier: GPL-3.0-or-later
import { type MicrophoneInput, type RtlSdrInput, type RtlSdrSettings } from '@dsdweb/inputs';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { validSetting } from './radio-settings';
import { downloadJson, Head, Readout, Row, mhz } from './ui';

export function MicrophoneControls({ input, inverted, setInverted }: {
  input?: MicrophoneInput; inverted: boolean; setInverted(value: boolean): void;
}) {
  const [level, setLevel] = useState<MicrophoneInput['level']>();
  useEffect(() => {
    if (!input) { setLevel(undefined); return; }
    const timer = setInterval(() => setLevel(input.level), 100);
    return () => clearInterval(timer);
  }, [input]);
  return <>
    <Row label="Polarity"><span><input type="checkbox" aria-label="Invert polarity" checked={inverted}
      onChange={(event) => setInverted(event.target.checked)} /> <span className="muted">invert</span></span></Row>
    {input && <Row label="Level"><meter className="meter" min={0} max={1} value={level?.peak ?? 0} /></Row>}
    {level?.clipping && <p className="alert" role="alert">Input clipping. Lower the source level.</p>}
  </>;
}

function NumberSetting({ label, value, min, max, step, disabled, commit, extra }: {
  label: string; value: number; min: number; max: number; step: number; disabled: boolean; commit(value: number): void;
  extra?: ReactNode;
}) {
  return <Row label={label}>
    <input type="number" aria-label={label} min={min} max={max} step={step} key={value} defaultValue={value} disabled={disabled}
      onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
      onBlur={({ currentTarget: field }) => {
        if (!field.validity.valid || !Number.isFinite(field.valueAsNumber)) { field.value = String(value); return; }
        const next = field.valueAsNumber;
        field.value = String(value);
        if (next !== value) commit(next);
      }} />
    {extra}
  </Row>;
}

export function RadioControls({ settings, input, busy, running, fixedCapture, autoSpan, onChange }: {
  settings: RtlSdrSettings; input?: RtlSdrInput; busy: boolean; running: boolean; fixedCapture?: boolean; autoSpan?: boolean;
  onChange(settings: RtlSdrSettings): void;
}) {
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const pending = useRef(false);
  const link = useRadioStatus(input);
  const locked = applying || (busy && !running);
  const captureLocked = locked || Boolean(busy && fixedCapture);

  async function apply<K extends keyof RtlSdrSettings>(name: K, value: RtlSdrSettings[K], update: () => Promise<void> | undefined) {
    if (!validSetting(name, value) || locked || pending.current) return;
    if (!input) {
      onChange({ ...settings, [name]: value, ...(name === 'ppm' ? { autoPpm: false } : {}) });
      return;
    }
    pending.current = true;
    setApplying(true);
    setError('');
    try {
      await update();
      onChange(input.settings);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { pending.current = false; setApplying(false); }
  }

  return <>
    {!autoSpan && <NumberSetting label="Frequency (MHz)" min={0.000001} max={1766} step={0.000001} value={settings.frequencyHz / 1e6}
      disabled={captureLocked} commit={(value) => {
        const hz = Math.round(value * 1e6);
        void apply('frequencyHz', hz, () => input?.setFrequency(hz));
      }} />}
    <Row label="Gain">
      <select aria-label="Gain" value={settings.gainDb ?? 'auto'} disabled={locked} onChange={(event) => {
        const db = event.target.value === 'auto' ? null : Number(event.target.value);
        void apply('gainDb', db, () => input?.setGain(db));
      }}><option value="auto">Auto</option>
        {Array.from({ length: 49 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} dB</option>)}
      </select>
    </Row>
    <NumberSetting label="PPM" min={-300} max={300} step={1} disabled={captureLocked}
      value={settings.autoPpm && input && link.status ? link.status.ppm : settings.ppm}
      commit={(ppm) => void apply('ppm', ppm, () => input?.setPpm(ppm))}
      extra={<button type="button" className="tag" aria-label="Automatic correction" aria-pressed={!fixedCapture && settings.autoPpm} disabled={locked || fixedCapture}
        onClick={() => void apply('autoPpm', !settings.autoPpm, () => input?.setAutoPpm(!settings.autoPpm))}>AUTO</button>} />
    {!autoSpan && <NumberSetting label="Sample rate (MS/s)" min={1.024} max={2.4} step={0.000001} value={settings.sampleRate / 1e6}
      disabled={busy || applying} commit={(rate) => void apply('sampleRate', Math.round(rate * 1e6), () => undefined)} />}
    <Row label="Bias tee"><span><input type="checkbox" aria-label="Bias tee" checked={settings.biasTee} disabled={locked}
      onChange={(event) => {
        const on = event.target.checked;
        void apply('biasTee', on, () => input?.setBiasTee(on));
      }} /> <span className="muted">{settings.biasTee ? 'on' : 'off'}</span></span></Row>
    {error && <p className="alert" role="alert">{error}</p>}
  </>;
}

export function useRadioStatus(input: RtlSdrInput | undefined, interval = 200) {
  const [state, setState] = useState<{ status?: RtlSdrInput['status']; settings?: RtlSdrInput['settings'] }>({});
  useEffect(() => {
    if (!input) { setState({}); return; }
    const timer = setInterval(() => setState({ status: input.status, settings: input.settings }), interval);
    return () => clearInterval(timer);
  }, [input, interval]);
  return state;
}

/** USB link counters for the running receiver. */
export function RadioLink({ input, active, fixedCapture }: { input: RtlSdrInput; active: boolean; fixedCapture?: boolean }) {
  const running = useRadioStatus(active ? input : undefined);
  const status = active ? running.status : undefined;
  const settings = active ? running.settings : undefined;
  if (active && (!status || !settings)) return null;
  return <>
    <Head title="Link">
      <button type="button" className="btn small" onClick={() => downloadJson('dsdweb-usb-timing.json', input.controlDiagnostics)}>USB timing JSON</button>
    </Head>
    {status && settings && <Readout label="RTL-SDR status" items={[
      ...(!fixedCapture ? [['Requested channel', `${mhz(settings.frequencyHz)} MHz`] as [string, string]] : []),
      ['Requested center', status.requestedFrequencyHz ? `${mhz(status.requestedFrequencyHz)} MHz` : '—'],
      ['Tuned center', status.frequencyHz ? `${mhz(status.frequencyHz)} MHz` : '—'],
      ['Bytes read', status.bytesRead.toLocaleString()],
      ['Bytes dropped', status.droppedBytes.toLocaleString()],
      ['Reopens', status.recoveries],
    ]} />}
  </>;
}
