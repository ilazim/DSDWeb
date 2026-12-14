// SPDX-License-Identifier: GPL-3.0-or-later
import { type MicrophoneInput, type RtlSdrInput, type RtlSdrSettings } from '@dsdweb/inputs';
import { useEffect, useRef, useState } from 'react';
import { validSetting } from './radio-settings';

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
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={inverted}
      onChange={(event) => setInverted(event.target.checked)} /> Invert polarity</label>
    {input && <div className="grid gap-1 text-sm">
      <label htmlFor="mic-level">Input level</label>
      <meter id="mic-level" className="w-full" min={0} max={1} value={level?.peak ?? 0} />
      {level?.clipping && <p className="notice" role="alert">Microphone clipping — lower input gain.</p>}
    </div>}
  </>;
}

function NumberSetting({ label, value, min, max, step, disabled, commit }: {
  label: string; value: number; min: number; max: number; step: number; disabled: boolean; commit(value: number): void;
}) {
  return <label className="field">{label}
    <input className="number-setting" type="number" min={min} max={max} step={step} key={value} defaultValue={value} disabled={disabled}
      onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
      onBlur={({ currentTarget: field }) => {
        if (!field.validity.valid || !Number.isFinite(field.valueAsNumber)) { field.value = String(value); return; }
        const next = field.valueAsNumber;
        field.value = String(value);
        if (next !== value) commit(next);
      }} />
  </label>;
}

export function RadioControls({ settings, input, busy, running, onChange }: {
  settings: RtlSdrSettings; input?: RtlSdrInput; busy: boolean; running: boolean; onChange(settings: RtlSdrSettings): void;
}) {
  const [status, setStatus] = useState<RtlSdrInput['status']>();
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const pending = useRef(false);
  const locked = applying || (busy && !running);
  useEffect(() => {
    if (!input) { setStatus(undefined); return; }
    const timer = setInterval(() => setStatus(input.status), 200);
    return () => clearInterval(timer);
  }, [input]);

  async function apply<K extends keyof RtlSdrSettings>(name: K, value: RtlSdrSettings[K], update: () => Promise<void> | undefined) {
    if (!validSetting(name, value) || locked || pending.current) return;
    if (!input) {
      onChange({ ...settings, [name]: value });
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
    <div className="grid grid-cols-2 gap-3">
      <NumberSetting label="Frequency (MHz)" min={0.000001} max={1766} step={0.000001} value={settings.frequencyHz / 1e6}
        disabled={locked} commit={(mhz) => {
          const hz = Math.round(mhz * 1e6);
          void apply('frequencyHz', hz, () => input?.setFrequency(hz));
        }} />
      <NumberSetting label="PPM" min={-300} max={300} step={1} value={settings.ppm} disabled={locked}
        commit={(ppm) => void apply('ppm', ppm, () => input?.setPpm(ppm))} />
      <label className="field">Gain
        <select aria-label="Gain" value={settings.gainDb ?? 'auto'} disabled={locked} onChange={(event) => {
          const db = event.target.value === 'auto' ? null : Number(event.target.value);
          void apply('gainDb', db, () => input?.setGain(db));
        }}><option value="auto">Auto</option>
          {Array.from({ length: 49 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} dB</option>)}
        </select>
      </label>
      <NumberSetting label="Sample rate (MS/s)" min={1.024} max={2.4} step={0.000001} value={settings.sampleRate / 1e6}
        disabled={busy || applying} commit={(rate) => void apply('sampleRate', Math.round(rate * 1e6), () => undefined)} />
    </div>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={settings.biasTee} disabled={locked}
      onChange={(event) => {
        const on = event.target.checked;
        void apply('biasTee', on, () => input?.setBiasTee(on));
      }} /> Bias tee</label>
    {error && <p className="notice" role="alert">{error}</p>}
    {input && status && <dl className="readout" aria-label="RTL-SDR status">
      <div><dt>Requested channel</dt><dd>{(settings.frequencyHz / 1e6).toFixed(6)} MHz</dd></div>
      <div><dt>Requested center</dt><dd>{status.requestedFrequencyHz ? `${(status.requestedFrequencyHz / 1e6).toFixed(6)} MHz` : '—'}</dd></div>
      <div><dt>Tuned center</dt><dd>{status.frequencyHz ? `${(status.frequencyHz / 1e6).toFixed(6)} MHz` : '—'}</dd></div>
      <div><dt>Bytes read</dt><dd>{status.bytesRead.toLocaleString()}</dd></div>
      <div><dt>Bytes dropped</dt><dd>{status.droppedBytes.toLocaleString()}</dd></div>
      <div><dt>Reopens</dt><dd>{status.recoveries}</dd></div>
    </dl>}
  </>;
}
