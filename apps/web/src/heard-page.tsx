// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { clearHeard, heardTalkgroupRow, useHeard } from './heard-store';
import { encryptionFlag, systemLabel, type HeardSystem, type HeardTalkgroup } from './heard';
import { saveTalkgroup, selectGroup, useLists } from './lists-store';
import { Head, Outcome, Readout, Row, mhz, useRunner } from './ui';

const hex = (value: number, width = 1) => `0x${value.toString(16).toUpperCase().padStart(width, '0')}`;
const clock = (ms: number) => ms ? new Date(ms).toLocaleString() : '—';

const siteOf = (system: HeardSystem) => system.family === 1
  ? system.dmrSite != null ? String(system.dmrSite) : system.siteText || '—'
  : system.site != null ? String(system.site) : system.siteText || '—';

function systemFacts(system: HeardSystem): [string, string][] {
  const facts: ([string, string] | undefined)[] = [
    ['Protocol', system.protocol || '—'],
    system.type ? ['Type', system.type] : undefined,
    system.vendor ? ['Vendor', system.vendor] : undefined,
  ];
  if (system.family === 2) {
    if (system.nac != null) facts.push(['NAC', hex(system.nac, 3)]);
    if (system.wacn != null) facts.push(['WACN', system.wacn.toString(16).toUpperCase()]);
    if (system.sysid != null) facts.push(['System ID', hex(system.sysid)]);
    if (system.rfss != null) facts.push(['RFSS', String(system.rfss)]);
    if (system.site != null) facts.push(['Site', String(system.site)]);
  } else if (system.family === 1) {
    if (system.colorCode != null) facts.push(['CC', String(system.colorCode)]);
    if (system.net != null) facts.push(['Net', String(system.net)]);
    if (system.dmrSite != null) facts.push(['Site', String(system.dmrSite)]);
    if (system.sysCode != null) facts.push(['SYS', hex(system.sysCode)]);
  } else if (system.family === 3) {
    if (system.ran != null) facts.push(['RAN', String(system.ran)]);
  }
  facts.push(
    ['Control', system.controlHz.length ? system.controlHz.map((hz) => mhz(hz)).join(' · ') : '—'],
    ['Voice', system.voiceHz.length ? system.voiceHz.map((hz) => mhz(hz)).join(' · ') : '—'],
    ['First heard', clock(system.firstHeard)],
    ['Last heard', clock(system.lastHeard)],
  );
  return facts.filter((fact): fact is [string, string] => Boolean(fact));
}

function encryptionDetail(talkgroup: HeardTalkgroup) {
  const parts = [
    talkgroup.algorithms.length ? `ALG ${talkgroup.algorithms.join(' · ')}` : '',
    talkgroup.keyIds.length ? `KEY ${talkgroup.keyIds.map((id) => hex(id)).join(' · ')}` : '',
  ].filter(Boolean);
  return parts.join(' · ') || '—';
}

export function HeardPage() {
  const { book, loaded } = useHeard();
  const { groups, groupId } = useLists();
  const { busy, message: notice, error, run } = useRunner();
  const [selected, setSelected] = useState('');
  const systems = Object.values(book).sort((left, right) => right.lastHeard - left.lastHeard);
  const active = book[selected] ?? systems[0];
  const group = groups.find((list) => list.id === groupId);
  const talkgroups = active ? Object.values(active.talkgroups).sort((left, right) => right.lastHeard - left.lastHeard) : [];
  const radios = active ? Object.values(active.radios).sort((left, right) => right.calls - left.calls || right.lastHeard - left.lastHeard) : [];
  const canAdd = (talkgroup: HeardTalkgroup) => Boolean(group && !busy
    && !group.rows.some((row) => row.selector === String(talkgroup.id)));

  function exportExcel() {
    const snapshot = useHeard.getState().book;
    void run(async () => {
      const { downloadHeardWorkbook } = await import('./heard-export');
      await downloadHeardWorkbook(snapshot);
    }, 'Downloaded Heard workbook.');
  }

  function add(talkgroup: HeardTalkgroup) {
    if (!group) return;
    const position = group.rows.reduce((highest, row) => Math.max(highest, row.position), -1) + 1;
    void run(async () => {
      await saveTalkgroup(heardTalkgroupRow(group.id, position, talkgroup));
    }, `Added TG ${talkgroup.id} to ${group.name}.`);
  }

  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="heard-systems-title">
        <Head title="Systems heard" id="heard-systems-title">
          <span className="muted">{systems.length}</span>
          <button type="button" className="btn small" disabled={busy || !loaded || !systems.length}
            onClick={exportExcel}>Export to Excel</button>
          <button type="button" className="btn small" disabled={busy || (!systems.length)}
            onClick={() => void run(clearHeard, 'Cleared heard data.')}>Clear</button>
        </Head>
        <Row label="System">
          <select aria-label="Heard system" value={active?.key ?? ''} disabled={!systems.length}
            onChange={(event) => setSelected(event.target.value)}>
            {systems.map((system) => <option key={system.key} value={system.key}>{systemLabel(system)}</option>)}
          </select>
        </Row>
        {active ? <>
          {active.siteText && <p className="note" title={active.siteText}>{active.siteText}</p>}
          <Readout label="System detail" items={systemFacts(active)} />
        </> : <p className="empty-row">{loaded ? 'Nothing heard yet. Start a decode to build the list.' : 'Loading heard data…'}</p>}
        <Outcome message={notice} error={error} />
      </section>

      <div>
        <section aria-labelledby="heard-talkgroups-title">
          <Head title="Talkgroups" id="heard-talkgroups-title">{active ? `${talkgroups.length}` : ''}</Head>
        <Row label="Add to list">
          <select aria-label="Talkgroup list" value={groupId} disabled={busy || !groups.length}
            onChange={(event) => selectGroup(event.target.value)}>
            <option value="">{groups.length ? 'None' : 'No group lists saved'}</option>
            {groups.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </Row>
        {talkgroups.length ? <table className="grid" aria-label="Heard talkgroups">
          <thead><tr><th>TG</th><th>Alias</th><th>Calls</th><th>Enc</th><th>Algorithm</th><th>Last</th><th><span className="sr-only">List</span></th></tr></thead>
          <tbody>{talkgroups.map((talkgroup) => {
            const flag = encryptionFlag(talkgroup);
            return <tr key={talkgroup.id}>
              <td>TG {talkgroup.id}</td>
              <td className="wrap">{talkgroup.alias || '—'}</td>
              <td className="num">{talkgroup.calls}</td>
              <td className={flag === 'Clear' ? 'ok' : 'warn'}>{flag}</td>
              <td className="wrap muted">{encryptionDetail(talkgroup)}</td>
              <td className="muted">{clock(talkgroup.lastHeard)}</td>
              <td><button type="button" className="btn small" disabled={!canAdd(talkgroup)}
                aria-label={`Add TG ${talkgroup.id} to list`} onClick={() => add(talkgroup)}>Add</button></td>
            </tr>;
          })}</tbody>
        </table> : <p className="empty-row">{active ? 'No talkgroups heard in this system.' : 'No system selected.'}</p>}
        </section>

        <section aria-labelledby="heard-radios-title">
        <Head title="Radio IDs" id="heard-radios-title">{active ? `${radios.length}` : ''}</Head>
        {radios.length ? <table className="grid" aria-label="Heard radio IDs">
          <thead><tr><th>Radio</th><th>Alias</th><th>Calls</th><th>Talkgroups</th><th>Last</th></tr></thead>
          <tbody>{radios.map((radio) => <tr key={radio.id}>
            <td>{radio.id}</td>
            <td className="wrap">{radio.alias || '—'}</td>
            <td className="num">{radio.calls}</td>
            <td className="wrap">{radio.talkgroups.length ? radio.talkgroups.map((id) => `TG ${id}`).join(' · ') : '—'}</td>
            <td className="muted">{clock(radio.lastHeard)}</td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">{active ? 'No radio IDs heard in this system.' : 'No system selected.'}</p>}
      </section>
    </div>
  </div>
  </div>;
}
