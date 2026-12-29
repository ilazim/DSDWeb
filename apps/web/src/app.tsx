// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Account } from './account-panel';
import { defaultAdapter } from './account-sync';
import { ActivityPanel } from './activity-panel';
import { AudioPanel } from './audio-panel';
import { BrandMark } from './brand-mark';
import { HeardPage } from './heard-page';
import { loadHeard } from './heard-store';
import { KeysPage } from './keys-page';
import { ChannelMapsPage, TalkgroupsPage } from './list-pages';
import { RadioLink, useRadioStatus } from './live-source-controls';
import { RemotePage } from './remote-page';
import { onJoinLink, pendingJoin } from './remote-internet';
import { loadReconnectTarget } from './remote-client';
import { SharePanel } from './share-panel';
import { refreshLists } from './lists-store';
import { usePlotsSetting } from './plots-setting';
import { PositionMap } from './position-map';
import { QualityPanel } from './quality-panel';
import { ReceiverPanel, SystemPanel } from './receiver-panel';
import { RecordingCapture, RecordingsPage, useRecordingFiles } from './recording-panel';
import { useReceiver } from './receiver-store';
import { useReplay } from './replay';
import { MultiVfoPanel } from './multi-vfo-panel';
import { Shortcuts } from './shortcuts';
import { ScopePlots, SpectrumPlots, usePlots, type ChannelMarker } from './signal-plots';
import { SourcePanel, type SourceInfo } from './source-panel';
import { ThemePicker, useTheme } from './theme';
import { TrunkingPanel, useTrunk } from './trunking-panel';
import { UtcClock } from './utc-clock';
import { mhz } from './ui';

const tabs = [
  { id: 'monitor', label: 'Monitor' },
  { id: 'channel-maps', label: 'Channel maps' },
  { id: 'talkgroups', label: 'Talkgroups' },
  { id: 'heard', label: 'Heard' },
  { id: 'map', label: 'Map' },
  { id: 'recordings', label: 'Recordings' },
  { id: 'keys', label: 'Keys' },
  { id: 'share', label: 'Share' },
  { id: 'remote', label: 'Remote' },
] as const;

type TabId = (typeof tabs)[number]['id'];

const rateLabel = (rate?: number) => !rate ? '—' : rate >= 1e6 ? `${(rate / 1e6).toFixed(3)} MS/s` : `${(rate / 1e3).toFixed(1)} kS/s`;
const gainLabel = (gain?: number | null) => gain === undefined ? '—' : gain === null ? 'Auto' : `${gain.toFixed(1)} dB`;

export const ppmLabel = (ppm?: number, auto?: boolean) => {
  const value = ppm === undefined ? '—' : `${ppm > 0 ? '+' : ''}${ppm}`;
  return auto ? `AUTO ${value}` : value;
};

export function App() {
  const { theme, setTheme, applyRemote, resolved } = useTheme();
  const [plots, setPlots] = usePlotsSetting();
  const { start, startFixed, stop, decode, audio, audioError, spanControls, spanPlayback, visuals, live, command,
    diagnosticRadio, recording, setRecording, recordingsRevision, captureError, vfoLanes, soloVfo, setSoloVfo } = useReplay(plots);
  const phase = useReceiver((state) => state.phase);
  const error = useReceiver((state) => state.error);
  const system = useReceiver((state) => state.system);
  const status = useReceiver((state) => state.status);
  const spanLanes = useReceiver((state) => state.spanLanes);
  const spanCenterHz = useReceiver((state) => state.spanCenterHz);
  const outsideSpanHz = useReceiver((state) => state.outsideSpanHz);
  const laneError = useReceiver((state) => state.laneError);
  const [invite, setInvite] = useState(pendingJoin);
  const [tab, setTab] = useState<TabId>(() => invite || loadReconnectTarget() ? 'remote' : 'monitor');
  // The sharing tabs open their stores on first use, then stay mounted so a pairing in progress survives a tab switch.
  const [opened, setOpened] = useState<ReadonlySet<TabId>>(new Set());
  if (!opened.has(tab)) setOpened(new Set([...opened, tab]));
  const [info, setInfo] = useState<SourceInfo>({ input: 'WAV file', sampleRateKnown: false });
  const files = useRecordingFiles(recordingsRevision, tab === 'recordings');
  const recovering = phase === 'Recovering RTL-SDR';
  const busy = phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping' || recovering;
  const radio = live?.kind === 'rtl-sdr' ? live : undefined;
  const radioRunning = live?.kind === 'rtl-sdr' && phase === 'Decoding';
  const bridgeRunning = phase === 'Decoding' && live?.kind === 'bridge' && live.tunable;
  const rigctl = live?.kind === 'bridge' && live.options.mode === 'pcm' && live.options.rigctl;
  const trunkRunning = vfoLanes === undefined && (radioRunning || bridgeRunning);
  const link = useRadioStatus(radio, 500);
  const trunk = useTrunk({ radioRunning: trunkRunning, rigctl });

  const centerHz = (busy && (spanLanes || vfoLanes) ? spanCenterHz : undefined) || system?.center_freq_hz || info.frequencyHz;
  const markerControlHz = vfoLanes ? undefined : busy && spanLanes ? info.frequencyHz : trunk.cc;
  const markers = useMemo<ChannelMarker[]>(() => [
    ...(markerControlHz ? [{ hz: markerControlHz, kind: 'cc' as const, label: `CC ${mhz(markerControlHz, 4)}` }] : []),
    ...(trunk.vc ? [{ hz: trunk.vc, kind: 'vc' as const, label: `VC ${mhz(trunk.vc, 4)}` }] : []),
    ...(busy ? spanLanes ?? [] : []).flatMap(({ carrierHz }) => carrierHz ? [{ hz: carrierHz, kind: 'vc' as const, label: `VC ${mhz(carrierHz, 4)}` }] : []),
    ...(vfoLanes ?? []).map(({ freqHz }) => ({ hz: freqHz, kind: 'vc' as const, label: `VFO ${mhz(freqHz, 4)}` })),
  ], [busy, markerControlHz, spanLanes, trunk.vc, vfoLanes]);
  const signal = usePlots(visuals, busy, resolved, plots, centerHz, markers);

  useEffect(() => { void refreshLists().catch(() => {}); }, []);
  useEffect(() => { void loadHeard().catch(() => {}); }, []);
  useEffect(() => onJoinLink((next) => { setInvite(next); setTab('remote'); }), []);

  const frequency = vfoLanes ? centerHz : system?.vc_freq_hz || system?.center_freq_hz || system?.cc_freq_hz || info.frequencyHz;
  const sync = (vfoLanes ? vfoLanes.some(row => row.calls.length) : (status?.synctype ?? system?.synctype ?? -1) >= 0) && phase === 'Decoding';
  const tone = phase === 'Decoding' ? 'live' : phase === 'Failed' ? 'fail' : 'idle';

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + step + tabs.length) % tabs.length;
    if (!step && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    setTab(tabs[target].id);
    document.getElementById(`tab-${tabs[target].id}`)?.focus();
  }

  return (
    <div className="app" data-tab={tab}>
      <header className="topbar">
        <h1 className="wordmark"><BrandMark />DSDWEB</h1>
        <div className="tabs" role="tablist" aria-label="Sections">
          {tabs.map(({ id, label }, index) => (
            <button key={id} id={`tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`}
              tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)} onKeyDown={(event) => moveTab(event, index)}>{label}</button>
          ))}
        </div>
        <div className="spacer" />
        <span className="cell" data-tone={tone}><span className="lamp" aria-hidden="true" /><b role="status" className="phase">{phase}</b></span>
        <span className="cell" aria-label="Device"><b>{info.device ?? info.input}</b></span>
        <UtcClock />
        <ThemePicker theme={theme} onChange={setTheme} />
        <Shortcuts audio={audio} />
      </header>

      <div className="monitor" role="tabpanel" id="panel-monitor" aria-labelledby="tab-monitor" hidden={tab !== 'monitor'}>
        <aside className="rail left">
          <SourcePanel busy={busy} stopping={phase === 'Stopping'} running={phase === 'Decoding'} recovering={recovering}
            live={live} onStart={start} onStartVfo={startFixed} onStop={stop} onInfo={setInfo} decode={decode} />
          <AudioPanel audio={audio} error={audioError} spanPlayback={busy && spanLanes ? spanPlayback : undefined} />
          {diagnosticRadio && <RadioLink input={diagnosticRadio} active={radio === diagnosticRadio} fixedCapture={vfoLanes !== undefined} />}
        </aside>
        <main className="center">
          {error && <p className="alert banner" role="alert">{error}</p>}
          {!vfoLanes && <SystemPanel tunedHz={info.frequencyHz} />}
          <SpectrumPlots plots={signal} visible={plots} live={busy} centerHz={centerHz} />
          {vfoLanes ? <MultiVfoPanel lanes={vfoLanes} solo={soloVfo} setSolo={setSoloVfo} /> : <>
            <div className="split">
              <ReceiverPanel command={trunkRunning && !spanLanes ? command : undefined} />
              <TrunkingPanel command={command} radioRunning={trunkRunning} rigctl={rigctl} lanes={busy ? spanLanes : undefined}
                controlHz={info.frequencyHz} outsideHz={busy ? outsideSpanHz : undefined} laneError={laneError} spanControls={spanControls} />
            </div>
            <ActivityPanel />
          </>}
        </main>
        <aside className="rail right">
          {!vfoLanes && <>
            <ScopePlots plots={signal} visible={plots} />
            <QualityPanel ppmApplied={radio && info.autoPpm && link.status && link.status.ppm !== info.ppm ? link.status.ppm : undefined} />
            <RecordingCapture files={files} recording={recording} setRecording={setRecording} captureError={captureError} />
          </>}
        </aside>
      </div>
      <div role="tabpanel" id="panel-channel-maps" aria-labelledby="tab-channel-maps" hidden={tab !== 'channel-maps'} className="pane"><ChannelMapsPage /></div>
      <div role="tabpanel" id="panel-talkgroups" aria-labelledby="tab-talkgroups" hidden={tab !== 'talkgroups'} className="pane">
        <TalkgroupsPage command={command} radioRunning={trunkRunning} rigctl={rigctl} />
      </div>
      <div role="tabpanel" id="panel-heard" aria-labelledby="tab-heard" hidden={tab !== 'heard'} className="pane"><HeardPage /></div>
      <div role="tabpanel" id="panel-map" aria-labelledby="tab-map" hidden={tab !== 'map'} className="pane"><PositionMap /></div>
      <div role="tabpanel" id="panel-recordings" aria-labelledby="tab-recordings" hidden={tab !== 'recordings'} className="pane"><RecordingsPage files={files} visible={tab === 'recordings'} /></div>
      <div role="tabpanel" id="panel-keys" aria-labelledby="tab-keys" hidden={tab !== 'keys'} className="pane"><KeysPage /></div>
      <div role="tabpanel" id="panel-share" aria-labelledby="tab-share" hidden={tab !== 'share'} className="pane">{opened.has('share') && <SharePanel />}</div>
      <div role="tabpanel" id="panel-remote" aria-labelledby="tab-remote" hidden={tab !== 'remote'} className="pane">{opened.has('remote') && <RemotePage invite={invite} visible={tab === 'remote'} />}</div>

      <footer className="statusbar">
        <span><span className="lamp" data-tone={sync ? 'live' : 'idle'} aria-hidden="true" /><b>{sync ? 'Sync' : 'No sync'}</b></span>
        <span>Freq <b>{mhz(frequency)}</b></span>
        <span>Rate <b>{rateLabel(link.status?.sampleRate || signal.rate || info.sampleRate)}</b></span>
        <span>Gain <b>{gainLabel(radio ? link.settings?.gainDb : info.gainDb)}</b></span>
        <span>PPM <b>{ppmLabel(radio && link.status && info.autoPpm ? link.status.ppm : info.ppm, info.autoPpm)}</b></span>
        <span>Drop <b>{link.status ? link.status.droppedBytes.toLocaleString() : '—'}</b></span>
        <span>Engine <b>wasm</b></span>
        <span><button type="button" className="tag" aria-pressed={plots} onClick={() => setPlots(!plots)}>Plots</button></span>
        <span><a className="tag" href="/docs/" target="_blank" rel="noopener">Docs</a></span>
        <span className="end"><Account adapter={defaultAdapter} theme={theme} applyTheme={applyRemote} /></span>
      </footer>
    </div>
  );
}
