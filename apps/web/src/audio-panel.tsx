// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineAudio } from '@dsdweb/engine';
import * as Switch from '@radix-ui/react-switch';
import { useEffect, useState } from 'react';

export function AudioPanel({ audio, error }: { audio: EngineAudio; error: string }) {
  const [volume, setVolume] = useState(audio.volume);
  const [muted, setMuted] = useState(audio.muted);
  const [stats, setStats] = useState(() => audio.stats);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setStats(audio.stats);
      setVolume(audio.volume);
      setMuted(audio.muted);
    }, 250);
    return () => window.clearInterval(timer);
  }, [audio]);

  return (
    <section className="panel" aria-labelledby="audio-title">
      <div className="section-index">05 / PLAYBACK</div>
      <h2 id="audio-title">Audio</h2>
      <p className="muted mt-1 text-sm">Playback enables when you start a decode.</p>
      {error && <p className="notice mt-3" role="alert">{error}</p>}
      <div className="mt-4 grid gap-3">
        <label className="field">
          <span className="flex justify-between">Volume <span className="micro">{Math.round(volume * 100)}%</span></span>
          <input aria-label="Volume" type="range" min="0" max="1" step="0.01" value={volume} onChange={(event) => {
            const next = event.target.valueAsNumber;
            audio.volume = next;
            setVolume(next);
          }} />
        </label>
        <div className="flex items-center justify-between gap-3 text-sm">
          <label htmlFor="mute">Mute</label>
          <Switch.Root className="switch" id="mute" checked={muted} onCheckedChange={(next) => {
            audio.muted = next;
            setMuted(next);
          }}><Switch.Thumb className="thumb" /></Switch.Root>
        </div>
      </div>
      <dl className="readout mt-4">
        <div><dt>Underrun frames</dt><dd>{stats.underrunFrames.toLocaleString()}</dd></div>
        <div><dt>Overrun frames</dt><dd>{stats.overrunFrames.toLocaleString()}</dd></div>
        <div><dt>Output</dt><dd>{stats.drained ? 'Drained' : stats.playedFrames ? 'Playing' : 'Waiting'}</dd></div>
      </dl>
    </section>
  );
}
