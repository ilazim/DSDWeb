// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { channelModes, inSpan, tunerSpan, toDraft, validateDraft, withEntry, withoutEntry, type Draft } from './channel-map-edit';
import { saveChannelMap } from './lists-store';
import { loadRadioSettings } from './radio-settings';
import type { ChannelMap } from './trunking-lists';
import { Head, mhz, type useRunner } from './ui';

const blank: Draft = { channel_number: '', mhz: '', name: '', mode: '' };

function Fields({ draft, set, label }: { draft: Draft; set: (draft: Draft) => void; label: string }) {
  const bind = (key: keyof Draft) => ({ value: draft[key], onChange: (event: { target: { value: string } }) => set({ ...draft, [key]: event.target.value }) });
  return <>
    <td><input type="text" inputMode="numeric" size={6} aria-label={`${label} LCN`} {...bind('channel_number')} /></td>
    <td><input type="text" inputMode="decimal" size={11} aria-label={`${label} frequency (MHz)`} {...bind('mhz')} /></td>
    <td><input type="text" aria-label={`${label} name`} {...bind('name')} /></td>
    <td><select aria-label={`${label} mode`} {...bind('mode')}>{channelModes.map((mode) => <option key={mode} value={mode}>{mode || 'none'}</option>)}</select></td>
  </>;
}

export function ChannelRows({ map, busy, run }: { map: ChannelMap; busy: boolean; run: ReturnType<typeof useRunner>['run'] }) {
  const [editing, setEditing] = useState(-1);
  const [draft, setDraft] = useState<Draft>(blank);
  const [adding, setAdding] = useState<Draft>(blank);
  const [problem, setProblem] = useState('');
  const settings = loadRadioSettings();
  const span = tunerSpan(settings.frequencyHz, settings.sampleRate);
  const covered = map.entries.filter((entry) => inSpan(entry, span)).length;

  function commit(value: Draft, index: number, done: () => void) {
    const result = validateDraft(value, map.entries, index);
    const { entry, error } = result;
    if (!entry) { setProblem(error ?? ''); return; }
    setProblem('');
    void run(async () => { await saveChannelMap({ name: map.name, entries: withEntry(map.entries, entry, index) }, map.id); done(); }, 'Saved channel map row.');
  }

  return <>
    <Head title="Rows" id="channel-rows-title">{`${map.entries.length} rows`}</Head>
    <p className="dim" aria-label="Tuner span">
      Tuner span {mhz(span.low)} to {mhz(span.high)} MHz at {mhz(settings.frequencyHz)} MHz center, {(settings.sampleRate / 1e6).toFixed(3)} MS/s · {covered} of {map.entries.length} in span
    </p>
    {problem && <p className="alert" role="alert">{problem}</p>}
    <table className="grid">
      <thead><tr><th>LCN</th><th>Frequency (MHz)</th><th>Name</th><th>Mode</th><th>Span</th><th /></tr></thead>
      <tbody>
        {map.entries.map((row, i) => editing === i ? <tr key={i}>
          <Fields draft={draft} set={setDraft} label="Edit" />
          <td />
          <td className="row-actions">
            <button type="button" className="btn small" disabled={busy} onClick={() => commit(draft, i, () => setEditing(-1))}>Save</button>
            <button type="button" className="btn small" disabled={busy} onClick={() => { setEditing(-1); setProblem(''); }}>Cancel</button>
          </td>
        </tr> : <tr key={i}>
          <td>{row.channel_number}</td><td>{mhz(row.frequency_hz)}</td><td className="wrap">{row.name}</td><td className="muted">{row.mode}</td>
          <td><span className="tag">{inSpan(row, span) ? 'In span' : 'Outside'}</span></td>
          <td className="row-actions">
            <button type="button" className="btn small" disabled={busy} onClick={() => { setEditing(i); setDraft(toDraft(row)); setProblem(''); }}>Edit</button>
            <button type="button" className="btn small" disabled={busy}
              onClick={() => void run(async () => { setEditing(-1); await saveChannelMap({ name: map.name, entries: withoutEntry(map.entries, i) }, map.id); }, 'Deleted channel map row.')}>Delete</button>
          </td>
        </tr>)}
        <tr>
          <Fields draft={adding} set={setAdding} label="New" />
          <td />
          <td className="row-actions"><button type="button" className="btn small" disabled={busy} onClick={() => commit(adding, -1, () => setAdding(blank))}>Add row</button></td>
        </tr>
      </tbody>
    </table>
  </>;
}
