// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';
import { deleteRecording, getRecording, listRecordings } from './recordings';

export function RecordingsPanel({ revision, recording, setRecording, captureError }: {
  revision: number; recording: boolean; setRecording(value: boolean): void; captureError: string;
}) {
  const supported = typeof globalThis.navigator?.storage?.getDirectory === 'function' && Boolean(navigator.locks);
  const [files, setFiles] = useState<Awaited<ReturnType<typeof listRecordings>>>([]);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState<{ name: string; url: string }>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!supported) return;
    let canceled = false;
    void listRecordings().then((next) => { if (!canceled) setFiles(next); })
      .catch((failure) => { if (!canceled) setError(String(failure)); });
    return () => { canceled = true; };
  }, [revision, supported]);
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

  return <section className="panel" aria-labelledby="recordings-title">
    <div className="section-index">09 / LOCAL AUDIO</div>
    <h2 id="recordings-title">Call recordings</h2>
    <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={recording} disabled={!supported}
      onChange={(event) => setRecording(event.target.checked)} /> Record decoded calls</label>
    <p className="muted mt-2 text-xs">{supported ? 'WAV files stay in this browser. At 64 MiB, the oldest recordings are removed first.' : 'Local recording storage is unavailable in this browser.'}</p>
    {(error || captureError) && <p role="alert" className="notice mt-2">{error || captureError}</p>}
    {playing && <div className="mt-3">
      <p className="muted text-xs wrap-anywhere">{playing.name}</p>
      <audio className="mt-1 w-full" aria-label="Recording playback" src={playing.url} controls />
    </div>}
    {files.length ? <ul className="event-list mt-3" aria-label="Saved recordings">
      {files.map(({ name, size }) => <li key={name}>
        <p className="text-sm wrap-anywhere">{name}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="muted text-xs">{(size / 1024).toFixed(1)} KiB</span>
          {(['play', 'download', 'delete'] as const).map((action) => <button key={action} type="button" className="button"
            disabled={busy} onClick={() => void act(name, action)}>{action[0].toUpperCase() + action.slice(1)}</button>)}
        </div>
      </li>)}
    </ul> : <p className="empty mt-3">No saved calls.</p>}
  </section>;
}
