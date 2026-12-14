// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes, type EngineInput, type VoiceMode } from '@dsdweb/engine';
import { useState } from 'react';

const sources = [
  { id: 'wav', label: 'WAV file', files: [{ label: 'WAV file', accept: '.wav,audio/wav' }] },
  { id: 'iq', label: 'I/Q replay', files: [{ label: 'I/Q sidecar', accept: '.json,application/json' }, { label: 'I/Q data' }] },
  { id: 'live-audio', label: 'Live audio (coming later)' },
  { id: 'rtl-sdr', label: 'RTL-SDR (coming later)' },
] as const;

type SourceId = Extract<(typeof sources)[number], { files: unknown }>['id'];
type ReadInput = () => Promise<EngineInput>;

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

export function SourcePanel({ busy, stopping, onStart, onStop }: {
  busy: boolean; stopping: boolean; onStart(read: ReadInput, mode: VoiceMode): void; onStop(): void;
}) {
  const [source, setSource] = useState<SourceId>('wav');
  const [mode, setMode] = useState<VoiceMode>('auto');
  const [files, setFiles] = useState<Record<string, File>>({});
  const activeSource = sources.find((option) => option.id === source && 'files' in option);
  const fields = activeSource && 'files' in activeSource ? activeSource.files : [];
  const ready = fields.length > 0 && fields.every(({ label }) => Boolean(files[label]));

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
      <form className="mt-5 grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onStart(readInput, mode);
      }}>
        <label className="field">Input source
          <select value={source} disabled={busy} onChange={(event) => {
            const next = event.target.value as SourceId;
            setSource(next);
            if (next === 'wav' && mode === 'tetra') setMode('auto');
          }}>
            {sources.map((item) => <option key={item.id} value={item.id} disabled={!('files' in item)}>{item.label}</option>)}
          </select>
        </label>
        {fields.map((field) => <FileField key={field.label} label={field.label} accept={'accept' in field ? field.accept : undefined}
          disabled={busy} file={files[field.label]} onChange={(file) => setFiles((previous) => ({ ...previous, [field.label]: file }))} />)}
        <label className="field">Decode mode
          <select value={mode} disabled={busy} onChange={(event) => setMode(event.target.value as VoiceMode)}>
            {Object.entries(voiceModes).map(([id, preset]) => (
              <option key={id} value={id} disabled={'requiresIq' in preset && source !== 'iq'}>
                {preset.label}{'requiresIq' in preset && source !== 'iq' ? ' (I/Q only)' : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-1 grid grid-cols-[1fr_auto] gap-2">
          <button className="button primary" type="submit" disabled={busy || !ready}>Start decode</button>
          <button className="button" type="button" disabled={!busy || stopping} onClick={onStop}>Stop</button>
        </div>
      </form>
    </section>
  );
}
