// SPDX-License-Identifier: GPL-3.0-or-later
import type { CallSlot, SyncRow } from '@dsdweb/shared';
import { useState } from 'react';
import { ChannelRows } from './channel-map-rows';
import { SpanPlanPanel } from './span-plan-panel';
import { deleteChannelMap, importIntoLists, saveChannelMap, saveTalkgroup, selectGroup, selectMap, useLists } from './lists-store';
import { useReceiver } from './receiver-store';
import { applySelectedLists, queued, useTrunk, type TrunkProps } from './trunking-panel';
import { channelCsv, groupCsv } from './trunking-lists';
import { Head, Outcome, Row, mhz, useRunner } from './ui';

const groupId = (selector: string) => /^\d+$/.test(selector) && Number(selector) <= 0xffffff ? Number(selector) : 0;
export const modeLabel = (row: SyncRow<'talkgroup_rows'>) =>
  row.mode === 'B' ? 'Block' : row.mode === 'DE' ? 'Encrypted lockout' : 'Allow';

function ImportField({ label, kind, busy, run }: {
  label: string; kind: 'channels' | 'groups'; busy: boolean; run: ReturnType<typeof useRunner>['run'];
}) {
  return <label className="kv">
    <span className="k">{kind === 'channels' ? 'Channel map' : 'Group list'}</span>
    <input type="file" aria-label={label} accept=".csv,text/csv" disabled={busy} className="filepick" onChange={(event) => {
      const file = event.target.files?.[0];
      if (file) void run(() => importIntoLists(kind, file), `Saved ${file.name} in this browser.`);
      event.target.value = '';
    }} />
  </label>;
}

function download(name: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name.replace(/[\\/:*?"<>|]+/g, '_').replace(/\.csv$/i, '') || 'channel-map'}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

export function ChannelMapsPage() {
  const { maps, mapId } = useLists();
  const { busy, message, error, run } = useRunner();
  const [name, setName] = useState('');
  const map = maps.find((list) => list.id === mapId);
  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="channel-maps-title">
        <Head title="Channel maps" id="channel-maps-title" />
        <ImportField label="Import channel map CSV" kind="channels" busy={busy} run={run} />
        <Row label="Active map">
          <select aria-label="Active channel map" value={mapId} disabled={busy} onChange={(event) => { selectMap(event.target.value); setName(maps.find((list) => list.id === event.target.value)?.name ?? ''); }}>
            <option value="">None</option>{maps.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </Row>
        <Row label="Name">
          <input type="text" aria-label="Channel map name" value={name} maxLength={200} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </Row>
        <div className="btns single">
          <button type="button" className="btn" disabled={busy || !name.trim()}
            onClick={() => void run(async () => { selectMap((await saveChannelMap({ name: name.trim(), entries: [] })).id); }, 'Created channel map.')}>New empty map</button>
          {map && <button type="button" className="btn" disabled={busy || !name.trim() || name.trim() === map.name}
            onClick={() => void run(async () => { await saveChannelMap({ name: name.trim(), entries: map.entries }, map.id); }, 'Renamed channel map.')}>Rename</button>}
          {map && <button type="button" className="btn" disabled={busy} onClick={() => void run(() => { download(map.name, channelCsv(map)); return Promise.resolve(); }, `Exported ${map.name}.csv.`)}>Export CSV</button>}
          {map && <button type="button" className="btn" disabled={busy} onClick={() => void run(() => deleteChannelMap(map.id), 'Deleted channel map.')}>Delete map</button>}
        </div>
        <Outcome message={message} error={error} />
        {maps.length ? <ul className="lines" aria-label="Saved channel maps">
          {maps.map((list) => <li key={list.id}><span>{list.name}</span><span className="dim">{list.entries.length} rows</span></li>)}
        </ul> : <p className="empty-row">No channel maps saved.</p>}
      </section>
      <section aria-labelledby="channel-rows-title">
        <SpanPlanPanel map={map} />
        {map ? <ChannelRows key={map.id} map={map} busy={busy} run={run} />
          : <><Head title="Rows" id="channel-rows-title" /><p className="empty-row">Select a channel map to list its rows.</p></>}
      </section>
    </div>
  </div>;
}

function skip(call: CallSlot | undefined) {
  return call?.slot === 0 || call?.slot === 1 ? call.slot : undefined;
}

export function TalkgroupsPage({ command, radioRunning, rigctl = false }: TrunkProps) {
  const { groups, groupId: selected } = useLists();
  const calls = useReceiver((state) => state.calls);
  const { enabled } = useTrunk({ radioRunning, rigctl });
  const { busy, message, error, run } = useRunner();
  const [query, setQuery] = useState('');
  const group = groups.find((list) => list.id === selected);
  const needle = query.trim().toLowerCase();
  const matches = group?.rows.filter((row) => `${row.selector} ${row.name}`.toLowerCase().includes(needle)) ?? [];

  function setMode(row: SyncRow<'talkgroup_rows'>, allow: boolean) {
    const edited = { ...row, mode: allow ? 'A' : 'B', audio: allow, record: allow, stream: allow };
    const csv = group && groupCsv(group.rows.map((entry) => entry.id === row.id ? edited : entry));
    void run(async () => {
      await saveTalkgroup(edited);
      if (radioRunning && csv) await queued(command('import_group_list', { csv }));
    }, radioRunning ? 'Saved list edit and queued it for the decoder.' : 'Saved list edit. Apply the list when connected.');
  }

  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="group-lists-title">
        <Head title="Group lists" id="group-lists-title" />
        <ImportField label="Import group list CSV" kind="groups" busy={busy} run={run} />
        <Row label="Group list">
          <select aria-label="Group list" value={selected} disabled={busy} onChange={(event) => { selectGroup(event.target.value); setQuery(''); }}>
            <option value="">None</option>{groups.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </Row>
        <div className="btns single">
          <button type="button" className="btn" disabled={!radioRunning || busy}
            onClick={() => void run(() => applySelectedLists(command), 'List changes queued. Check decoder status for the import result.')}>Apply lists</button>
        </div>
        <Outcome message={message} error={error} />
      </section>
      <section aria-labelledby="talkgroups-title">
        <Head title="Talkgroups" id="talkgroups-title">{group ? `${matches.length} / ${group.rows.length}` : ''}</Head>
        {group ? <>
          <Row label="Filter">
            <input type="text" aria-label="Filter talkgroups" value={query} onChange={(event) => setQuery(event.target.value)} />
          </Row>
          <ul className="lines" aria-label="Talkgroup list editor">
            {matches.map((row) => {
              const id = groupId(row.selector);
              const call = id ? calls.find((item) => item.kind === 2 && item.state === 2 && item.tg_id === id) : undefined;
              const slot = skip(call);
              return <li key={row.id}>
                <span>{row.selector} {row.name} · {modeLabel(row)}</span>
                <span className="row-actions">
                  <button type="button" className="btn small" disabled={!enabled || !id || busy}
                    onClick={() => void run(() => queued(command('tg_hold_set', { value: id })), `Hold queued for TG ${id}.`)}>Hold</button>
                  <button type="button" className="btn small" disabled={!enabled || slot === undefined || busy}
                    onClick={() => { if (slot !== undefined) void run(() => queued(command('skip_slot', { value: slot })), 'Skip queued.'); }}>Skip</button>
                  {([true, false] as const).map((allow) => {
                    const on = allow ? row.mode === 'A' : row.mode === 'B';
                    return <button key={String(allow)} type="button" className="tag" aria-pressed={on} data-on={on} disabled={busy}
                      aria-label={`${allow ? 'Allow' : 'Block'} ${row.selector}`} onClick={() => { if (!on) setMode(row, allow); }}>{allow ? 'Allow' : 'Block'}</button>;
                  })}
                </span>
              </li>;
            })}
          </ul>
        </> : <p className="empty-row">Select a group list to edit its talkgroups.</p>}
      </section>
    </div>
  </div>;
}
