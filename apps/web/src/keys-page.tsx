// SPDX-License-Identifier: GPL-3.0-or-later
import { openKeyStore, type KeyProfile } from '@dsdweb/keys';
import { useCallback, useEffect, useState } from 'react';
import { buildKey, database, kindLabel, loadSelectedProfile, saveSelectedProfile, simpleKinds, type SimpleKind } from './keys-store';
import { buildStructured, emptyRow, isStructuredKind, maxRows, parseKeyCsv, structuredColumns, structuredKinds } from './keys-structured';
import { Head, Outcome, Row, useRunner } from './ui';

type Kind = SimpleKind | (typeof structuredKinds)[number];

type Store = Awaited<ReturnType<typeof openKeyStore>>;

async function withStore<T>(use: (store: Store) => Promise<T>) {
  const store = await openKeyStore(database);
  try { return await use(store); } finally { store.close(); }
}

export function KeysPage() {
  const [profiles, setProfiles] = useState<KeyProfile[]>([]);
  const [selected, setSelected] = useState(loadSelectedProfile);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<Kind>('aes');
  const [value, setValue] = useState('');
  const [rows, setRows] = useState<string[][]>([emptyRow('dmr-talkgroup-map')]);
  const structured = isStructuredKind(kind) ? kind : undefined;
  function changeKind(next: Kind) {
    setKind(next); setValue('');
    if (isStructuredKind(next)) setRows([emptyRow(next)]);
  }
  const [passphrase, setPassphrase] = useState('');
  const { busy, message, error, run } = useRunner();

  const refresh = useCallback(async () => {
    const list = await withStore((store) => store.list());
    setProfiles(list.sort((a, b) => a.name.localeCompare(b.name)));
  }, []);
  useEffect(() => { void refresh().catch(() => {}); }, [refresh]);

  function select(id: string) { setSelected(id); saveSelectedProfile(id); }

  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="keys-title">
        <Head title="Key profiles" id="keys-title" />
        <p className="note">Keys stay on this device and never sync.</p>
        {profiles.length ? <table className="grid" aria-label="Key profiles">
          <thead><tr><th>Use</th><th>Name</th><th>Kind</th><th>Keys</th><th /></tr></thead>
          <tbody>{profiles.map((profile) => <tr key={profile.id}>
            <td><input type="radio" name="key-profile" aria-label={`Use ${profile.name}`} checked={selected === profile.id}
              onChange={() => select(profile.id)} /></td>
            <td className="wrap">{profile.name}</td><td className="muted">{kindLabel(profile)}</td><td>{profile.keys.length}</td>
            <td><button type="button" className="btn" aria-label={`Delete ${profile.name}`} disabled={busy}
              onClick={() => void run(async () => {
                await withStore((store) => store.remove(profile.id));
                if (selected === profile.id) select('');
                await refresh();
              }, `Deleted ${profile.name}.`)}>Delete</button></td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">No key profiles saved.</p>}
        {selected && <button type="button" className="btn" onClick={() => select('')}>Use no profile</button>}
        <Outcome message={message} error={error} />
      </section>
      <section aria-labelledby="keys-add-title">
        <Head title="Add profile" id="keys-add-title" />
        <form onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const key = structured ? buildStructured(structured, rows) : buildKey(kind as SimpleKind, value);
            await withStore((store) => store.put({ name, keys: [key] }));
            setName(''); setValue(''); setRows(structured ? [emptyRow(structured)] : rows);
            await refresh();
          }, 'Saved key profile.');
        }}>
          <Row label="Name"><input type="text" aria-label="Profile name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} /></Row>
          <Row label="Kind"><select aria-label="Key kind" value={kind} onChange={(event) => changeKind(event.target.value as Kind)}>
            {[...simpleKinds, ...structuredKinds].map((id) => <option key={id} value={id}>{id}</option>)}
          </select></Row>
          {structured ? <>
            <table className="key-rows" aria-label="Key rows">
              <colgroup>{structuredColumns[structured].map(({ label }) => <col key={label} />)}<col className="key-rows-end" /></colgroup>
              <thead><tr>{structuredColumns[structured].map(({ label }) => <th key={label}>{label}</th>)}<th /></tr></thead>
              <tbody>{rows.map((cells, index) => <tr key={index}>
                {structuredColumns[structured].map(({ label, masked }, column) => <td key={label}>
                  <input type={masked ? 'password' : 'text'} aria-label={`${label} ${index + 1}`} autoComplete="off" spellCheck={false}
                    className="input" value={cells[column]}
                    onChange={(event) => setRows(rows.map((old, at) => at === index ? old.map((cell, to) => to === column ? event.target.value : cell) : old))} />
                </td>)}
                <td><button type="button" className="btn" aria-label={`Remove row ${index + 1}`} disabled={rows.length < 2}
                  onClick={() => setRows(rows.filter((_, at) => at !== index))}>×</button></td>
              </tr>)}</tbody>
            </table>
            <div className="btns">
              <button type="button" className="btn" disabled={rows.length >= maxRows[structured]}
                onClick={() => setRows([...rows, emptyRow(structured)])}>Add row</button>
            </div>
            <Row label="CSV"><input type="file" aria-label="Import CSV rows" accept=".csv,text/csv,text/plain" className="filepick" disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                void run(async () => { setRows(parseKeyCsv(structured, await file.text())); }, `Loaded rows from ${file.name}.`);
              }} /></Row>
          </> : <Row label="Value"><input type="password" aria-label="Key value" autoComplete="off" value={value}
            onChange={(event) => setValue(event.target.value)} /></Row>}
          <div className="btns"><button className="btn go" type="submit"
            disabled={busy || !name.trim() || (structured ? !rows.some((cells) => cells.some((cell) => cell.trim())) : !value.trim())}>Save</button></div>
        </form>
        <Head title="Key file" />
        <Row label="Passphrase"><input type="password" aria-label="File passphrase" autoComplete="off" value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)} /></Row>
        <div className="btns">
          <button type="button" className="btn" disabled={busy || !passphrase.trim() || !profiles.length}
            onClick={() => void run(async () => {
              const file = await withStore((store) => store.exportFile(passphrase));
              const url = URL.createObjectURL(new Blob([file], { type: 'application/json' }));
              const link = document.createElement('a');
              link.href = url; link.download = 'dsdweb-keys.json'; link.click();
              URL.revokeObjectURL(url);
            }, 'Exported key file.')}>Export</button>
        </div>
        <Row label="Import"><input type="file" aria-label="Import key file" accept=".json,application/json" disabled={busy || !passphrase.trim()}
          className="filepick" onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            void run(async () => {
              const text = await file.text();
              await withStore((store) => store.importFile(text, passphrase));
              await refresh();
            }, `Imported ${file.name}.`);
          }} /></Row>
      </section>
    </div>
  </div>;
}
