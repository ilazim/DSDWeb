// SPDX-License-Identifier: GPL-3.0-or-later
import { ActivityPanel } from './activity-panel';
import { AudioPanel } from './audio-panel';
import { ReceiverPanel, SystemPanel } from './receiver-panel';
import { useReceiver } from './receiver-store';
import { useReplay } from './replay';
import { SourcePanel } from './source-panel';
import { SignalPlots } from './signal-plots';
import { TrunkingPanel } from './trunking-panel';
import { QualityPanel } from './quality-panel';
import { RecordingsPanel } from './recording-panel';
import { PositionMap } from './position-map';
import { Shortcuts } from './shortcuts';
import { ThemePicker, useTheme } from './theme';
import { UtcClock } from './utc-clock';

export function App() {
  const { theme, setTheme, resolved } = useTheme();
  const { start, stop, audio, audioError, visuals, live, command, recording, setRecording, recordingsRevision, captureError } = useReplay();
  const phase = useReceiver((state) => state.phase);
  const error = useReceiver((state) => state.error);
  const busy = phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping';
  const radioRunning = live?.kind === 'rtl-sdr' && phase === 'Decoding';
  return (
    <div className="console">
      <div className="status-strip micro muted">
        <span>DSDWEB / DIGITAL VOICE</span>
        <span className="flex items-center gap-4"><UtcClock /><ThemePicker theme={theme} onChange={setTheme} /></span>
      </div>
      <header className="masthead">
        <div className="flex items-center gap-4">
          <div className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="30" height="30" fill="none"><path d="M3 16h4l3-7 4 14 4-18 4 22 3-11h4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <div><h1>DSD<span>Web</span></h1><p className="muted text-sm">Digital voice decoder</p></div>
        </div>
        <div className="text-right">
          <div className="micro muted">DECODER STATUS</div>
          <p role="status" className="status" data-live={busy} data-warning={phase === 'Failed'}>{phase}</p>
          <Shortcuts audio={audio} />
        </div>
      </header>
      {error && <p className="notice mt-4" role="alert">{error}</p>}
      <main className="workspace">
        <div className="grid content-start gap-4">
          <SourcePanel busy={busy} stopping={phase === 'Stopping'} running={phase === 'Decoding'} live={live} onStart={start} onStop={stop} />
          <AudioPanel audio={audio} error={audioError} />
          <QualityPanel />
        </div>
        <div className="grid min-w-0 content-start gap-4">
          <div className="signal-grid">
            <ReceiverPanel command={radioRunning ? command : undefined} />
            <SystemPanel />
          </div>
          {visuals && <SignalPlots reader={visuals} active={busy} theme={resolved} />}
          <TrunkingPanel command={command} radioRunning={radioRunning || (phase === 'Decoding' && live?.kind === 'bridge' && live.tunable)}
            rigctl={live?.kind === 'bridge' && live.options.mode === 'pcm' && live.options.rigctl} />
          <ActivityPanel />
          <PositionMap />
          <RecordingsPanel revision={recordingsRevision} recording={recording} setRecording={setRecording} captureError={captureError} />
        </div>
      </main>
      <footer className="flex flex-wrap justify-between gap-2 pb-4 micro muted">
        <span>DSD-NEO / WEBASSEMBLY</span><span>FILES DECODE LOCALLY IN THIS BROWSER</span>
      </footer>
    </div>
  );
}
