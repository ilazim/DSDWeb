// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineAudio } from '@dsdweb/engine';
import type { PlaybackMode } from '@dsdweb/trunking';
import * as Switch from '@radix-ui/react-switch';
import { useEffect, useState } from 'react';
import { downloadJson, Head, Readout, Row } from './ui';

export function AudioPanel({ audio, error, spanPlayback }: { audio: EngineAudio; error: string;
  spanPlayback?: { mode: PlaybackMode; setMode(mode: PlaybackMode): void } }) {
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
    <section aria-labelledby="audio-title">
      <Head title="Audio" id="audio-title">
        <button type="button" className="btn small" onClick={() => downloadJson('dsdweb-playback-timing.json', audio.diagnostics())}>Playback timing JSON</button>
      </Head>
      {error && <p className="alert" role="alert">{error}</p>}
      <Row label="Volume">
        <span className="flex items-center gap-2">
          <input aria-label="Volume" type="range" min="0" max="1" step="0.01" value={volume} onChange={(event) => {
            const next = event.target.valueAsNumber;
            audio.volume = next;
            setVolume(next);
          }} />
          <span className="mono w-7 text-right">{Math.round(volume * 100)}</span>
        </span>
      </Row>
      <div className="kv">
        <span className="k" id="mute-label">Mute</span>
        <span><Switch.Root className="tag" aria-labelledby="mute-label" checked={muted} onCheckedChange={(next) => {
          audio.muted = next;
          setMuted(next);
        }}>{muted ? 'On' : 'Off'}</Switch.Root></span>
      </div>
      {spanPlayback && <Row label="Voice playback">
        <select aria-label="Voice playback" value={spanPlayback.mode}
          onChange={event => spanPlayback.setMode(event.target.value === 'mix' ? 'mix' : 'priority')}>
          <option value="priority">Priority</option><option value="mix">Mix</option>
        </select>
      </Row>}
      <Readout items={[
        ['Output', stats.drained ? 'Drained' : stats.playedFrames ? 'Playing' : 'Waiting'],
        ['Underrun', stats.underrunFrames.toLocaleString()],
        ['Overrun', stats.overrunFrames.toLocaleString()],
      ]} />
    </section>
  );
}
