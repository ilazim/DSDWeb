// SPDX-License-Identifier: GPL-3.0-or-later
import { recordingMetadataSchema, type RecordingMetadata } from '@dsdweb/remote';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { downloadRecording, RecordingDock, RecordingPlayButton, useRecordingPlayer } from './recording-player';
import { remoteConnection, useRemote } from './remote-client';
import { Head } from './ui';

const emptyPage = { items: [] } as { items: RecordingMetadata[]; next?: number };

export function RemoteRecordings({ children, onAvailability, visible }: {
  children: (list: ReactNode) => ReactNode; onAvailability?: (allowed: boolean) => void; visible: boolean;
}) {
  const client = remoteConnection();
  const initialAllowed = useRemote((view) => view.role?.permissions.includes('history.recordings') ?? false);
  const mode = useRemote((view) => view.mode);
  const [allowed, setAllowed] = useState(() => initialAllowed && !onAvailability);
  const [page, setPage] = useState(emptyPage);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const player = useRecordingPlayer();
  const { clear } = player;
  const work = useRef<AbortController>(undefined);
  const releaseDownload = useRef<() => void>(undefined);

  const reset = useCallback(() => {
    work.current?.abort();
    releaseDownload.current?.();
    releaseDownload.current = undefined;
  }, []);

  useEffect(() => {
    if (!client) return;
    let active = true;
    let changed = false;
    const stop = client.onRecordingAccess((canBrowse) => {
      changed = true;
      reset();
      clear();
      setAllowed(canBrowse);
      onAvailability?.(canBrowse);
      setPage(emptyPage);
      setError('');
    });
    void client.watchRecordings().then((canBrowse) => {
      if (active && !changed) { setAllowed(canBrowse); onAvailability?.(canBrowse); }
    }, () => {
      if (active && !changed) { setAllowed(false); onAvailability?.(false); }
    });
    return () => { active = false; stop(); reset(); };
  }, [client, onAvailability, reset, clear]);

  useLayoutEffect(() => {
    reset();
    clear();
  }, [visible, mode, reset, clear]);

  async function run(message: string, action: (signal: AbortSignal) => Promise<void>) {
    if (work.current) return;
    const operation = new AbortController();
    work.current = operation;
    setBusy(message);
    setError('');
    try { await action(operation.signal); }
    catch (failure) { if (!operation.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally {
      if (work.current === operation) {
        work.current = undefined;
        setBusy('');
      }
    }
  }

  function browse(before?: number) {
    if (!client) return;
    void run('Loading recordings…', async (signal) => {
      const { items, next } = await client.history('recordings', { before, limit: 25 });
      signal.throwIfAborted();
      setPage({ items: items.map((item) => recordingMetadataSchema.parse(item)), next });
    });
  }

  function play(item: RecordingMetadata) {
    if (!client || work.current) return;
    void player.select({ id: item.id, label: label(item), loading: 'Receiving recording…' }, (signal) => client.fetchRecording(item.id, signal));
  }

  function download(item: RecordingMetadata) {
    if (!client) return;
    void run('Receiving recording…', async (signal) => {
      const blob = await client.fetchRecording(item.id, signal);
      signal.throwIfAborted();
      releaseDownload.current?.();
      releaseDownload.current = downloadRecording(blob, `call-${item.id}.wav`);
    });
  }

  const blocked = Boolean(busy) || player.receiving;
  const list = allowed && <section aria-labelledby="remote-recordings-title">
    <Head title="Host recordings" id="remote-recordings-title" />
    <div className="btns">
      <button type="button" className="btn" disabled={blocked} onClick={() => browse()}>Load latest recordings</button>
      {page.next !== undefined && <button type="button" className="btn" disabled={blocked} onClick={() => browse(page.next)}>Older recordings</button>}
    </div>
    {busy && <p className="note" aria-live="polite">{busy}</p>}
    {error && <p className="alert" role="alert">{error}</p>}
    {page.items.length ? <ul className="lines recording-list" aria-label="Host recordings">{page.items.map((item) => <li key={item.id} aria-current={player.current?.id === item.id || undefined}>
      <span>{label(item)}</span>
      <span className="row-actions">
        <span className="dim">{(item.bytes / 1024).toFixed(1)} KiB</span>
        <RecordingPlayButton player={player} id={item.id} label={label(item)} unavailable={Boolean(busy)} onPlay={() => play(item)} />
        <button type="button" className="btn small" disabled={blocked} onClick={() => download(item)}>Download</button>
      </span>
    </li>)}</ul> : page !== emptyPage && <p className="empty-row">No permitted recordings on this page.</p>}
  </section>;
  return <div className="recordings-layout remote-recordings-layout">
    <div className="recordings-scroll" tabIndex={0} role="group" aria-label={onAvailability ? 'Remote history' : 'Remote receiver view'}>{children(list)}</div>
    <div className="recordings-footer" hidden={!allowed || !player.current}><div className="page-grid">
      <RecordingDock player={player} label="Host recording playback" />
    </div></div>
  </div>;
}

function label({ start, protocol_label, tg_id, enc }: RecordingMetadata) {
  return [new Date(start).toLocaleString(), protocol_label, tg_id !== undefined && `TG ${tg_id}`, enc && 'Protected audio'].filter(Boolean).join(' · ');
}
