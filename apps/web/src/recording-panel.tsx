// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';
import { deleteRecording, getRecording, listRecordings } from './recordings';
import { Head, Row } from './ui';

type Files = Awaited<ReturnType<typeof listRecordings>>;

export const canStoreRecordings = () => typeof globalThis.navigator?.storage?.getDirectory === 'function' && Boolean(navigator.locks);

/** Reload on capture changes or when opening the recordings tab (another receiver may have saved a call). */
export function useRecordingFiles(revision: number, viewing = false) {
  const [files, setFiles] = useState<Files>([]);
  const [error, setError] = useState('');
  const available = canStoreRecordings();
  useEffect(() => {
    if (!available) return;
    let canceled = false;
    void listRecordings().then((next) => { if (!canceled) setFiles(next); })
      .catch((failure) => { if (!canceled) setError(String(failure)); });
    return () => { canceled = true; };
  }, [revision, available, viewing]);
  return { files, setFiles, error, setError, available };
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

export function RecordingsPage({ files: { files, setFiles, error, setError, available } }: { files: RecordingFiles }) {
  const [playing, setPlaying] = useState<{ name: string; url: string }>();
  const [busy, setBusy] = useState(false);
  useEffect(() => () => { if (playing) URL.revokeObjectURL(playing.url); }, [playing]);

  async function act(name: string, action: 'play' | 'download' | 'delete') {
    setBusy(true);
    setError('');
    try {
      if (action === 'delete') {
        if (playing?.name === name) setPlaying(undefined);
        await deleteRecording(name);
        setFiles(await listRecordings());
      } else {
        const url = URL.createObjectURL(await getRecording(name));
        if (action === 'play') setPlaying({ name, url });
        else {
          const link = document.createElement('a');
          link.href = url;
          link.download = name;
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      }
    } catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }

  return <div className="page"><section aria-labelledby="recordings-title" className="narrow">
    <Head title="Call recordings" id="recordings-title">{files.length ? `${files.length} saved` : ''}</Head>
    {!available && <p className="note">Local recording storage is unavailable in this browser.</p>}
    {error && <p role="alert" className="alert">{error}</p>}
    {playing && <div>
      <p className="note">{playing.name}</p>
      <audio aria-label="Recording playback" src={playing.url} controls />
    </div>}
    {files.length ? <ul className="lines" aria-label="Saved recordings">
      {files.map(({ name, size }) => <li key={name}>
        <span>{name}</span>
        <span className="row-actions">
          <span className="dim">{(size / 1024).toFixed(1)} KiB</span>
          {(['play', 'download', 'delete'] as const).map((action) => <button key={action} type="button" className="btn small"
            disabled={busy} onClick={() => void act(name, action)}>{action[0].toUpperCase() + action.slice(1)}</button>)}
        </span>
      </li>)}
    </ul> : <p className="empty-row">No saved calls.</p>}
  </section></div>;
}
