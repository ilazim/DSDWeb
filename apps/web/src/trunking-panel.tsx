// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand, ApiResponse, CallSlot, SyncRow } from '@dsdweb/shared';
import { useEffect, useRef, useState } from 'react';
import { useReceiver } from './receiver-store';
import { channelCsv, groupCsv, importList, loadLists, withLocalLists } from './trunking-lists';

const format = (hz?: number) => hz ? `${(hz / 1e6).toFixed(6)} MHz` : '—';
const groupId = (selector: string) => /^\d+$/.test(selector) && Number(selector) <= 0xffffff ? Number(selector) : 0;

async function queued(result: Promise<ApiResponse>) {
  const reply = await result;
  if (!reply.ok) throw new Error(reply.error.message);
}

export function TrunkingPanel({ command, radioRunning, rigctl = false }: { command: ApiCommand; radioRunning: boolean; rigctl?: boolean }) {
  const status = useReceiver((state) => state.status);
  const calls = useReceiver((state) => state.calls);
  const system = useReceiver((state) => state.system);
  const [lists, setLists] = useState<Awaited<ReturnType<typeof loadLists>>>({ maps: [], groups: [] });
  const [mapId, setMap] = useState('');
  const [selectedGroupId, setGroup] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const [query, setQuery] = useState('');
  const map = lists.maps.find((list) => list.id === mapId);
  const group = lists.groups.find((list) => list.id === selectedGroupId);
  const statusAvailable = radioRunning && status?.available;
  const enabled = statusAvailable && status.trunking === true;
  const canTune = statusAvailable && (status.tunable || rigctl);
  const cc = enabled ? status.cc_freq_hz ?? system?.cc_freq_hz : undefined;
  const vc = enabled && status.trunk_tuned ? status.vc_freq_hz ?? system?.vc_freq_hz : undefined;

  useEffect(() => {
    let cancelled = false;
    void loadLists().then((next) => {
      if (!cancelled) setLists(next);
    }).catch((failure: unknown) => { if (!cancelled) setError(String(failure)); });
    return () => { cancelled = true; };
  }, []);

  async function run(action: () => Promise<void>, success: string) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try { await action(); setMessage(success); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { working.current = false; setBusy(false); }
  }

  async function applyLists() {
    await queued(map ? command('import_channel_map', { csv: channelCsv(map) }) : command('import_channel_map_clear'));
    await queued(group ? command('import_group_list', { csv: groupCsv(group.rows) }) : command('import_group_list_clear'));
  }

  function importFile(kind: 'channels' | 'groups', file: File) {
    void run(async () => {
      const result = await importList(kind, file);
      setLists(await loadLists());
      if (kind === 'channels') setMap(result.id);
      else setGroup(result.id);
    }, `Saved ${file.name} in this browser.`);
  }

  function editLockout(row: SyncRow<'talkgroup_rows'>) {
    void run(async () => {
      const blocked = row.mode === 'B' || row.mode === 'DE';
      const edited = { ...row, mode: blocked ? 'A' : 'B', audio: blocked, record: blocked, stream: blocked };
      const csv = group && groupCsv(group.rows.map((entry) => entry.id === row.id ? edited : entry));
      await withLocalLists((store) => store.put('talkgroup_rows', edited, row.id));
      const next = await loadLists();
      setLists(next);
      if (radioRunning && csv) await queued(command('import_group_list', { csv }));
    }, radioRunning ? 'Saved list edit and queued it for the decoder.' : 'Saved list edit. Apply the list when connected.');
  }

  const matches = group?.rows.filter((row) => `${row.selector} ${row.name}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  return <section className="panel" aria-labelledby="trunking-title">
    <div className="section-index">07 / CONTROL CHANNEL</div>
    <h2 id="trunking-title">Trunking</h2>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <button type="button" className="button" disabled={!canTune || busy} onClick={() => void run(async () => {
        if (!enabled && (map || group)) await applyLists();
        await queued(command('trunk_set', { value: enabled ? 0 : 1 }));
      }, enabled ? 'Disable requested.' : 'Enable requested. The decoder reports when it is following.')}>
        {enabled ? 'Disable trunking' : 'Enable trunking'}
      </button>
      <button type="button" className="button" disabled={!enabled || busy}
        onClick={() => void run(() => queued(command('tg_hold_set', { value: 0 })), 'Hold release queued.')}>
        Release hold
      </button>
    </div>
    {!radioRunning && <p className="muted mt-2 text-sm">Connect RTL-SDR on the system’s control channel. Use Auto for mixed P25 Phase 1/2 systems.</p>}
    <dl className="readout mt-3" aria-label="Trunking status">
      <div><dt>Tune state</dt><dd>{!enabled ? 'Off' : status.trunk_tuned ? 'Following voice' : cc ? 'Monitoring control' : 'Acquiring control'}</dd></div>
      <div><dt>Control channel</dt><dd>{format(cc)}</dd></div>
      <div><dt>Voice channel</dt><dd>{format(vc)}</dd></div>
    </dl>
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      <label className="field">Import channel map CSV
        <input type="file" aria-label="Import channel map CSV" accept=".csv,text/csv" disabled={busy} onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) importFile('channels', file);
          event.target.value = '';
        }} />
      </label>
      <label className="field">Import group list CSV
        <input type="file" aria-label="Import group list CSV" accept=".csv,text/csv" disabled={busy} onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) importFile('groups', file);
          event.target.value = '';
        }} />
      </label>
      <label className="field">Channel map
        <select aria-label="Channel map" value={mapId} disabled={busy} onChange={(event) => setMap(event.target.value)}>
          <option value="">None</option>{lists.maps.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
        </select>
      </label>
      <label className="field">Group list
        <select aria-label="Group list" value={selectedGroupId} disabled={busy} onChange={(event) => { setGroup(event.target.value); setQuery(''); }}>
          <option value="">None</option>{lists.groups.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
        </select>
      </label>
    </div>
    <button type="button" className="button mt-3" disabled={!canTune || busy}
      onClick={() => void run(applyLists, 'List changes queued. Check decoder status for the import result.')}>Apply lists</button>
    {message && <p className="muted mt-2 text-sm" aria-live="polite">{message}</p>}
    {error && <p className="notice mt-2" role="alert">{error}</p>}
    {map && <details className="mt-3"><summary>{map.entries.length} channel map rows</summary>
      <ul className="event-list mt-2">{map.entries.map((row, i) => <li key={i}>{row.channel_number} · {format(row.frequency_hz)} {row.name}</li>)}</ul>
    </details>}
    {group && <div className="mt-3">
      <label className="field">Filter talkgroups
        <input className="number-setting" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <ul className="event-list mt-2" aria-label="Talkgroup list editor">
        {matches.map((row) => {
          const id = groupId(row.selector);
          const call = id ? calls.find((item) => item.kind === 2 && item.state === 2 && item.tg_id === id) : undefined;
          return <li key={row.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>{row.selector} {row.name}{row.mode === 'B' || row.mode === 'DE' ? ' · Locked out' : ''}</span>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="button" disabled={!enabled || !id || busy}
                onClick={() => void run(() => queued(command('tg_hold_set', { value: id })), `Hold queued for TG ${id}.`)}>Hold</button>
              <button type="button" className="button" disabled={!enabled || (call?.slot !== 0 && call?.slot !== 1) || busy}
                onClick={() => { if (call?.slot === 0 || call?.slot === 1) void run(() => skipCall(command, call), 'Skip queued.'); }}>Skip</button>
              <button type="button" className="button" disabled={busy} onClick={() => editLockout(row)}>
                {row.mode === 'B' || row.mode === 'DE' ? 'Unlock' : 'Lock out'}
              </button>
            </div>
          </li>;
        })}
      </ul>
    </div>}
  </section>;
}

async function skipCall(command: ApiCommand, call: CallSlot) {
  if (call.slot === 0 || call.slot === 1) await queued(command('skip_slot', { value: call.slot }));
}
