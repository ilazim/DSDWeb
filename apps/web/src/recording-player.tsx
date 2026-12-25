// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';

type Selection = { id: string; label: string; loading?: string };

export function useRecordingPlayer() {
  const audio = useRef<HTMLAudioElement>(null);
  const source = useRef<{ element: HTMLAudioElement; url: string }>(undefined);
  const request = useRef<AbortController>(undefined);
  const [current, setCurrent] = useState<Selection>();
  const [receiving, setReceiving] = useState(false);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');

  const release = useCallback(() => {
    request.current?.abort();
    const media = source.current;
    source.current = undefined;
    if (!media) return;
    media.element.pause();
    media.element.removeAttribute('src');
    media.element.load();
    URL.revokeObjectURL(media.url);
  }, []);
  useLayoutEffect(() => release, [release]);

  const clear = useCallback(() => {
    release();
    setCurrent(undefined);
    setReady(false);
    setPlaying(false);
    setError('');
  }, [release]);

  function play(media: NonNullable<typeof source.current>) {
    setError('');
    void media.element.play().catch((failure: unknown) => {
      if (source.current !== media || media.element.error || (failure instanceof DOMException && failure.name === 'AbortError')) return;
      setError(failure instanceof DOMException && failure.name === 'NotAllowedError'
        ? 'Select Play to start playback.' : 'Could not play this recording.');
    });
  }

  function toggle() {
    const media = source.current;
    if (!media) return;
    if (media.element.paused) play(media);
    else media.element.pause();
  }

  async function select(recording: Selection, read: (signal: AbortSignal) => Promise<Blob>) {
    if (request.current) return;
    clear();
    const operation = new AbortController();
    request.current = operation;
    setCurrent(recording);
    setReceiving(true);
    try {
      const blob = await read(operation.signal);
      operation.signal.throwIfAborted();
      const element = audio.current;
      if (!element) return;
      const url = URL.createObjectURL(blob);
      const media = { element, url };
      source.current = media;
      element.src = url;
      setReady(true);
      setCurrent({ id: recording.id, label: recording.label });
      play(media);
    } catch (failure) {
      if (!operation.signal.aborted) {
        setCurrent({ id: recording.id, label: recording.label });
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      request.current = undefined;
      setReceiving(false);
    }
  }

  return { audio, current, receiving, ready, playing, error, setPlaying, setError, select, toggle, clear };
}

type Player = ReturnType<typeof useRecordingPlayer>;

const time = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

export function RecordingDock({ player, label }: { player: Player; label: string }) {
  const { audio, current, error, setError, ready, playing, setPlaying, toggle, clear } = player;
  const [position, setPosition] = useState({ elapsed: 0, duration: 0 });
  const { elapsed, duration } = ready ? position : { elapsed: 0, duration: 0 };
  const labelId = useId();
  function update(element: HTMLAudioElement) {
    setPosition({ elapsed: element.currentTime, duration: Number.isFinite(element.duration) ? element.duration : 0 });
  }
  function syncPlaying(element: HTMLAudioElement) {
    setPlaying(!element.paused && !element.ended);
  }

  return <div className="recording-dock" role="group" aria-label={label} aria-describedby={labelId}>
    <audio ref={audio} hidden onPlay={(event) => syncPlaying(event.currentTarget)} onPause={(event) => syncPlaying(event.currentTarget)}
      onEnded={(event) => syncPlaying(event.currentTarget)} onLoadedMetadata={(event) => update(event.currentTarget)}
      onDurationChange={(event) => update(event.currentTarget)} onTimeUpdate={(event) => update(event.currentTarget)}
      onEmptied={(event) => update(event.currentTarget)} onError={(event) => {
        if (event.currentTarget.error) setError('Could not load this recording.');
      }} />
    <span className="recording-dock-label" id={labelId} title={current?.label}>{current?.label}</span>
    <button type="button" className="btn small recording-dismiss" onClick={(event) => {
      if (event.detail === 0) {
        const list = event.currentTarget.closest('.recordings-layout')?.querySelector<HTMLElement>('.recordings-scroll');
        list?.focus({ preventScroll: true });
      }
      clear();
    }}>Dismiss</button>
    <div className="recording-dock-controls">
      <button type="button" className="btn small" disabled={!ready} onClick={toggle}>{playing ? 'Pause' : 'Play'}</button>
      <input type="range" aria-label="Seek recording" aria-valuetext={`${time(elapsed)} of ${time(duration)}`} min={0} max={duration} step="any"
        disabled={!duration} value={Math.min(elapsed, duration)} onChange={(event) => {
          const element = audio.current;
          if (!element) return;
          element.currentTime = event.currentTarget.valueAsNumber;
          update(element);
        }} />
      <span className="mono" aria-label="Elapsed and total time">{time(elapsed)} / {time(duration)}</span>
    </div>
    {current?.loading && <p className="muted" role="status">{current.loading}</p>}
    {error && <p className="alert" role="alert">{error}</p>}
  </div>;
}

export function RecordingPlayButton({ player, id, label, unavailable, onPlay }: {
  player: Player; id: string; label: string; unavailable: boolean; onPlay: () => void;
}) {
  const selected = player.current?.id === id;
  const canToggle = selected && player.ready;
  const blocked = player.receiving || (!canToggle && unavailable);
  return <button type="button" className="btn small recording-play" aria-description={label} aria-disabled={blocked || undefined}
    onClick={() => {
      if (blocked) return;
      if (canToggle) player.toggle();
      else onPlay();
    }}>
    {selected && player.playing ? 'Pause' : 'Play'}
  </button>;
}

export function downloadRecording(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  let timeout = window.setTimeout(release, 1000);
  function release() {
    if (!timeout) return;
    window.clearTimeout(timeout);
    timeout = 0;
    URL.revokeObjectURL(url);
  }
  return release;
}
