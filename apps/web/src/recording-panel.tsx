// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { downloadRecording, RecordingDock, RecordingPlayButton, useRecordingPlayer } from './recording-player';
import { deleteRecording, getRecording, listRecordings } from './recordings';
import { Head, Row } from './ui';

type Files = Awaited<ReturnType<typeof listRecordings>>;

export const canStoreRecordings = () => typeof globalThis.navigator?.storage?.getDirectory === 'function' && Boolean(navigator.locks);

/** Reload on capture changes or when opening the recordings tab (another receiver may have saved a call). */
export function useRecordingFiles(revision: number, viewing = false) {
  const [files, setFiles] = useState<Files>([]);
  const [error, setError] = useState('');
  const available = canStoreRecordings();
  const listing = useRef<symbol>(undefined);
  const refresh = useCallback(() => {
    const request = Symbol();
    listing.current = request;
    void listRecordings().then((next) => { if (listing.current === request) setFiles(next); })
      .catch((failure) => { if (listing.current === request) setError((current) => current || String(failure)); });
  }, []);
  useEffect(() => {
    if (!available) return;
    refresh();
    return () => { listing.current = undefined; };
  }, [revision, available, viewing, refresh]);
  return { files, setFiles, error, setError, available, refresh };
}

export type RecordingFiles = ReturnType<typeof useRecordingFiles>;

const mib = (bytes: number) => (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0);

/** The Monitor's capture toggle and stored count. */
export function RecordingCapture({ files, recording, setRecording, captureError }: {
  files: RecordingFiles; recording: boolean; setRecording(value: boolean): void; captureError: string;
}) {
  const stored = files.files.reduce((sum, file) => sum + file.size, 0);
  return <section aria-labelledby="capture-title">
    <Head title="Recording" id="capture-title" />
    <Row label="Capture">
      <span className="check"><input type="checkbox" aria-label="Record decoded calls" checked={recording} disabled={!files.available}
        onChange={(event) => setRecording(event.target.checked)} /> <span className={recording ? 'ok' : 'dim'}>{recording ? 'Armed' : 'Off'}</span></span>
    </Row>
    <div className="kv"><span className="k">Stored</span>
      <span className="mono">{files.available ? `${files.files.length} ${files.files.length === 1 ? 'call' : 'calls'}` : 'Unavailable'}</span></div>
    {files.available && <div className="kv"><span className="k">Used</span><span className="mono">{mib(stored)} / 64 MiB</span></div>}
    {(files.error || captureError) && <p role="alert" className="alert">{files.error || captureError}</p>}
  </section>;
}

export function RecordingsPage({ files: { files, setFiles, error, setError, available, refresh }, visible }: { files: RecordingFiles; visible: boolean }) {
  const player = useRecordingPlayer();
  const { clear } = player;
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [pendingDelete, setPendingDelete] = useState<string[]>([]);
  const confirmation = useRef<HTMLDialogElement>(null);
  const selectedNames = files.map(({ name }) => name).filter((name) => selected.has(name));
  const blocked = busy || player.receiving;
  useLayoutEffect(() => {
    if (visible) return;
    confirmation.current?.close();
    clear();
  }, [visible, clear]);

  function play(name: string) {
    setError('');
    void player.select({ id: name, label: name, loading: 'Opening recording…' }, () => getRecording(name));
  }

  async function download(name: string) {
    setBusy(true);
    setError('');
    try { downloadRecording(await getRecording(name), name); }
    catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }

  async function remove(names: string[]) {
    setBusy(true);
    setError('');
    if (player.current && names.includes(player.current.id)) clear();
    const deleted = new Set<string>();
    const failures: string[] = [];
    try {
      for (const name of names) {
        try {
          await deleteRecording(name);
          deleted.add(name);
        } catch (failure) { failures.push(String(failure)); }
      }
      setFiles((current) => current.filter(({ name }) => !deleted.has(name)));
      setSelected((current) => new Set([...current].filter((name) => !deleted.has(name))));
      if (failures.length) {
        setError(`Could not delete ${failures.length} of ${names.length} ${names.length === 1 ? 'recording' : 'recordings'}. ${failures[0]}`);
      }
      refresh();
    } finally { setBusy(false); }
  }

  return <section className="recordings-layout" aria-labelledby="recordings-title">
    <div className="page recordings-scroll" tabIndex={0} role="group" aria-labelledby="recordings-title"><div className="narrow">
      <Head title="Call recordings" id="recordings-title">{files.length ? `${files.length} saved` : ''}</Head>
      {!available && <p className="note">Local recording storage is unavailable in this browser.</p>}
      {error && <p role="alert" className="alert">{error}</p>}
      {files.length > 0 && <div className="row-actions recording-batch" role="group" aria-label="Recording selection">
        <button type="button" className="btn small" disabled={blocked || selectedNames.length === files.length}
          onClick={() => setSelected(new Set(files.map(({ name }) => name)))}>Select all</button>
        <button type="button" className="btn small" disabled={blocked || !selectedNames.length}
          onClick={() => setSelected(new Set())}>Clear selection</button>
        <span className="muted" aria-live="polite">{selectedNames.length} selected</span>
        <button type="button" className="btn small" aria-haspopup="dialog" disabled={blocked || !selectedNames.length}
          onClick={() => { setPendingDelete(selectedNames); confirmation.current?.showModal(); }}>Delete selected</button>
      </div>}
      {files.length ? <ul className="lines recording-list" aria-label="Saved recordings">
        {files.map(({ name, size }) => <li key={name} aria-current={player.current?.id === name || undefined}>
          <label className="check recording-selection">
            <input type="checkbox" aria-label={`Select ${name}`} checked={selected.has(name)} disabled={blocked} onChange={(event) => {
              const { checked } = event.currentTarget;
              setSelected((current) => {
                const next = new Set(current);
                if (checked) next.add(name);
                else next.delete(name);
                return next;
              });
            }} />
            <span>{name}</span>
          </label>
          <span className="row-actions">
            <span className="dim">{(size / 1024).toFixed(1)} KiB</span>
            <RecordingPlayButton player={player} id={name} label={name} unavailable={busy} onPlay={() => play(name)} />
            <button type="button" className="btn small" disabled={blocked} onClick={() => void download(name)}>Download</button>
            <button type="button" className="btn small" disabled={blocked} onClick={() => void remove([name])}>Delete</button>
          </span>
        </li>)}
      </ul> : <p className="empty-row">No saved calls.</p>}
      <dialog className="dialog" ref={confirmation} aria-labelledby="recordings-delete-title" aria-describedby="recordings-delete-description">
        <Head title="Delete selected recordings?" id="recordings-delete-title" />
        <p className="note" id="recordings-delete-description">
          Permanently delete {pendingDelete.length} {pendingDelete.length === 1 ? 'recording' : 'recordings'} from this device?
        </p>
        <form method="dialog" className="btns">
          <button type="submit" className="btn">Cancel</button>
          <button type="button" className="btn" onClick={() => {
            confirmation.current?.close();
            void remove(pendingDelete);
          }}>Delete {pendingDelete.length === 1 ? 'recording' : 'recordings'}</button>
        </form>
      </dialog>
    </div></div>
    <div className="recordings-footer" hidden={!player.current}><div className="narrow">
      <RecordingDock player={player} label="Recording playback" />
    </div></div>
  </section>;
}
