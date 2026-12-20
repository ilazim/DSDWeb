// SPDX-License-Identifier: GPL-3.0-or-later
import { recordingMetadataSchema, type RecordingMetadata } from '@dsdweb/remote';
import { useCallback, useEffect, useRef, useState } from 'react';
import { remoteConnection, useRemote } from './remote-client';
import { Head } from './ui';

const emptyPage = { items: [] } as { items: RecordingMetadata[]; next?: number };

export function RemoteRecordings({ onAvailability, visible = true }: { onAvailability?: (allowed: boolean) => void; visible?: boolean } = {}) {
  const client = remoteConnection();
  const initialAllowed = useRemote((view) => view.role?.permissions.includes('history.recordings') ?? false);
  const [allowed, setAllowed] = useState(() => initialAllowed && !onAvailability);
  const [page, setPage] = useState(emptyPage);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [playback, setPlayback] = useState<{ label: string; url: string }>();
  const work = useRef<AbortController>(undefined);
  const url = useRef<string>(undefined);
  const player = useRef<HTMLAudioElement>(null);

  const reset = useCallback(() => {
    work.current?.abort();
    work.current = undefined;
    stopPlayback(player.current);
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = undefined;
  }, []);

  useEffect(() => {
    if (!client) return;
    let active = true;
    let changed = false;
    const stop = client.onRecordingAccess((canBrowse) => {
      changed = true;
      reset();
      setAllowed(canBrowse);
      onAvailability?.(canBrowse);
      setPage(emptyPage);
      setPlayback(undefined);
      setBusy('');
      setError('');
    });
    void client.watchRecordings().then((canBrowse) => {
      if (active && !changed) { setAllowed(canBrowse); onAvailability?.(canBrowse); }
    }, () => {
      if (active && !changed) { setAllowed(false); onAvailability?.(false); }
    });
    return () => { active = false; stop(); reset(); };
  }, [client, onAvailability, reset]);

  useEffect(() => {
    if (visible) return;
    reset();
    setPlayback(undefined);
    setBusy('');
  }, [visible, reset]);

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

  function open(item: RecordingMetadata, action: 'play' | 'download') {
    if (!client) return;
    void run('Receiving recording…', async (signal) => {
      stopPlayback(player.current);
      if (url.current) URL.revokeObjectURL(url.current);
      url.current = undefined;
      setPlayback(undefined);
      const blob = await client.fetchRecording(item.id, signal);
      signal.throwIfAborted();
      const next = URL.createObjectURL(blob);
      url.current = next;
      if (action === 'play') setPlayback({ label: label(item), url: next });
      if (action === 'download') {
        const link = document.createElement('a');
        link.href = next;
        link.download = `call-${item.id}.wav`;
        link.click();
        setTimeout(() => {
          URL.revokeObjectURL(next);
          if (url.current === next) url.current = undefined;
        }, 1000);
      }
    });
  }

  if (!allowed) return null;
  return <section aria-labelledby="remote-recordings-title">
    <Head title="Host recordings" id="remote-recordings-title" />
    <div className="btns">
      <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => browse()}>Load latest recordings</button>
      {page.next !== undefined && <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => browse(page.next)}>Older recordings</button>}
    </div>
    {busy && <p className="note" aria-live="polite">{busy}</p>}
    {error && <p className="alert" role="alert">{error}</p>}
    {playback && <div><p className="note">{playback.label}</p><audio ref={player} key={playback.url} src={playback.url} controls autoPlay aria-label="Host recording playback" /></div>}
    {page.items.length ? <ul className="lines" aria-label="Host recordings">{page.items.map((item) => <li key={item.id}>
      <span>{label(item)}</span>
      <span className="row-actions">
        <span className="dim">{(item.bytes / 1024).toFixed(1)} KiB</span>
        <button type="button" className="btn small" disabled={Boolean(busy)} onClick={() => open(item, 'play')}>Play</button>
        <button type="button" className="btn small" disabled={Boolean(busy)} onClick={() => open(item, 'download')}>Download</button>
      </span>
    </li>)}</ul> : page !== emptyPage && <p className="empty-row">No permitted recordings on this page.</p>}
  </section>;
}

function stopPlayback(player: HTMLAudioElement | null) {
  if (!player) return;
  player.pause();
  player.removeAttribute('src');
  player.load();
}

function label({ start, protocol_label, tg_id, enc }: RecordingMetadata) {
  return [new Date(start).toLocaleString(), protocol_label, tg_id !== undefined && `TG ${tg_id}`, enc && 'Protected audio'].filter(Boolean).join(' · ');
}
