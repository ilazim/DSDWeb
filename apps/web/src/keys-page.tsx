// SPDX-License-Identifier: GPL-3.0-or-later
import { openKeyStore, type KeyProfile } from '@dsdweb/keys';
import { useCallback, useEffect, useState } from 'react';
import { buildKey, database, kindLabel, loadSelectedProfile, saveSelectedProfile, simpleKinds, type SimpleKind } from './keys-store';
import { Head, Outcome, Row, useRunner } from './ui';

type Store = Awaited<ReturnType<typeof openKeyStore>>;

async function withStore<T>(use: (store: Store) => Promise<T>) {
  const store = await openKeyStore(database);
  try { return await use(store); } finally { store.close(); }
}

export function KeysPage() {
  const [profiles, setProfiles] = useState<KeyProfile[]>([]);
  const [selected, setSelected] = useState(loadSelectedProfile);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<SimpleKind>('aes');
  const [value, setValue] = useState('');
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
            const key = buildKey(kind, value);
            await withStore((store) => store.put({ name, keys: [key] }));
            setName(''); setValue('');
            await refresh();
          }, 'Saved key profile.');
        }}>
          <Row label="Name"><input aria-label="Profile name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} /></Row>
          <Row label="Kind"><select aria-label="Key kind" value={kind} onChange={(event) => setKind(event.target.value as SimpleKind)}>
            {simpleKinds.map((id) => <option key={id} value={id}>{id}</option>)}
          </select></Row>
          <Row label="Value"><input type="password" aria-label="Key value" autoComplete="off" value={value}
            onChange={(event) => setValue(event.target.value)} /></Row>
          <div className="btns"><button className="btn go" type="submit" disabled={busy || !name.trim() || !value.trim()}>Save</button></div>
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
