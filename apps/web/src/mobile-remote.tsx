// SPDX-License-Identifier: GPL-3.0-or-later
import type { BandwidthMode, Permission, ReceiverTarget } from '@dsdweb/remote';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Account } from './account-panel';
import { defaultAdapter } from './account-sync';
import { BrandMark } from './brand-mark';
import { modeView } from './client-rules';
import { unshownEncrypted } from './encryption';
import { EncryptionDetail, EncryptionFlag, EncryptionStatus } from './encryption-flag';
import { disconnect, setMode, useRemote } from './remote-client';
import { RemoteCallControls, RemoteControls } from './remote-controls';
import { RemoteInviteShare } from './remote-invite-share';
import { AlertSection, AudioSection, callTarget, hex, History, inputs, modes, ReceiverPicker, RemotePage, RemoteSignal, TalkgroupPicker } from './remote-page';
import { RemoteRecordings } from './remote-recordings';
import type { RemotePlot } from './signal-plots';
import { ThemePicker, useTheme } from './theme';
import { Head, mhz, Readout, Row } from './ui';
import './mobile-remote.css';

const tabs = {
  live: { label: 'Live', path: 'M2 12h4l3-7 5 14 3-7h5' },
  signal: { label: 'Signal', path: 'M4 19V5m0 14h16M7 14l4-3 3 2 5-6' },
  history: { label: 'History', path: 'M3 9a9 9 0 1 1 1 8M3 4v5h5m4-2v5l4 2' },
  controls: { label: 'Controls', path: 'M6 3v4m0 4v10M12 3v10m0 4v4M18 3v2m0 4v12M3 7h6v4H3zm6 6h6v4H9zm6-8h6v4h-6z' },
  listen: { label: 'Listen', path: 'M4 13v-2a8 8 0 1 1 16 0v2M4 12h2a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 1-2Zm16 0h-2a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-1-2Z' },
};
type Tab = keyof typeof tabs;
type ThemeSettings = ReturnType<typeof useTheme>;
type ActivityCall = {
  slot?: number; callId?: string; kind?: number | string; tg_id?: number; tg_text?: string;
  protocol_label?: string; src_id?: number; src_text?: string; src_label?: string;
  enc?: boolean; decrypted?: boolean; enc_alg?: number; enc_kid?: number;
};

function Connected() {
  return <span className="mobile-link"><i className="lamp" aria-hidden="true" />Connected</span>;
}

function MobileHeading({ name, title }: { name: string; title: string }) {
  return <header className="mobile-page-heading mobile-spread">
    <div><p className="mobile-label">{name}</p><h1>{title}</h1></div><Connected />
  </header>;
}

function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="mobile-empty"><strong>{title}</strong>{children && <p className="muted">{children}</p>}</div>;
}

function MobileLive({ name, liveData, audio, metrics, encryption }: {
  name: string; liveData: boolean; audio: boolean; metrics: boolean; encryption: boolean;
}) {
  const { health, live, names, playing, playingEncrypted, audio: playback, receive, lastDecodeAt } = useRemote();
  const audioOnly = !liveData && audio;
  const down = health?.up === false;
  // The client retains the last system sample when decoding stops; label it as such.
  const system = liveData ? live.system : undefined;
  const frequency = system?.cc_freq_hz || system?.center_freq_hz || system?.vc_freq_hz;
  const frequencyLabel = system?.cc_freq_hz ? 'Control channel' : system?.center_freq_hz ? 'Center frequency' : system?.vc_freq_hz ? 'Voice channel' : 'Frequency';
  const identity = system?.identity;
  const ids: [string, ReactNode][] = [];
  if (typeof identity?.sysid === 'number') ids.push(['System ID', hex(identity.sysid)]);
  if (typeof identity?.rfss === 'number' && typeof identity?.site === 'number') ids.push(['RFSS / Site', `${identity.rfss} / ${identity.site}`]);
  else if (typeof identity?.rfss === 'number') ids.push(['RFSS', identity.rfss]);
  else if (typeof identity?.site === 'number') ids.push(['Site', identity.site]);
  if (typeof identity?.nac === 'number') ids.push(['NAC', hex(identity.nac, 3)]);
  if (metrics && typeof live.metrics?.snr_db === 'number') ids.push(['SNR', `${live.metrics.snr_db.toFixed(1)} dB`]);
  if (typeof identity?.wacn === 'number') ids.push(['WACN', identity.wacn.toString(16).toUpperCase()]);

  const playingHere = playback?.state === 'running' && !playback.muted && playback.volume > 0;
  const active = liveData && !down ? live.calls.filter((call) => call.state === 2) : [];
  // In audio-only mode the audible stream has no transmitting-radio data, even if the role can see it in Full mode.
  const availableCalls: ActivityCall[] = audioOnly ? (playingHere ? playing : []) : active;
  const calls = availableCalls.filter((call) => encryption || call.enc !== true);
  const anonymous = audioOnly ? (playingHere ? playingEncrypted : 0) : liveData && !down && !encryption ? unshownEncrypted(live.encryption, calls) : 0;
  const decrypted = audioOnly ? anonymous : live.encryption?.decrypted ?? 0;
  const selection = receive.applied?.effectiveSelection;
  const noGroups = selection?.kind === 'only' && selection.ids.length === 0;
  const input = health?.input && health.input !== 'none' ? inputs[health.input] : undefined;
  const lastDecode = lastDecodeAt === undefined ? undefined : new Date(lastDecodeAt).toLocaleTimeString([], { hour12: false });
  const status = audioOnly ? 'Audio only' : down ? 'Decoder stopped' : health?.up ? 'Decoder running' : 'Waiting for receiver';
  let empty = <Empty title="No current calls.">{down ? 'The receiver is stopped.' : system ? 'New calls will appear here.' : 'Waiting for system data.'}</Empty>;
  if (audioOnly) {
    if (noGroups) empty = <Empty title="No talkgroups to play">Check the receive preferences in Listen, or ask the receiver owner about access.</Empty>;
    else if (playback?.state === 'suspended') empty = <Empty title="Audio is paused">Open Listen to enable audio.</Empty>;
    else if (playback?.muted || playback?.volume === 0) empty = <Empty title="Audio is muted">Change playback in Listen.</Empty>;
    else empty = <Empty title="Waiting for audio">{down ? 'The receiver is stopped.' : 'Talkgroups appear here when their audio is playing.'}</Empty>;
  }

  return <>
    <section className="mobile-receiver-status" aria-label="Remote receiver">
      <header className="mobile-receiver-title">
        <div className="mobile-spread"><p className="mobile-label">{audioOnly ? 'Remote audio' : 'Receiver'}</p><Connected /></div>
        <h1>{name}</h1>
        <div className="mobile-spread mobile-receiver-summary mono">
          <strong className={down && !audioOnly ? 'warn' : undefined}>{status}</strong>
          {liveData && <span className="muted">{input}{lastDecode && `${input ? ' · ' : ''}Last decode ${lastDecode}`}</span>}
        </div>
        {health?.throttled && <p className="alert" role="alert">The host tab is hidden and its timers are being throttled.</p>}
        {!audioOnly && health?.recovery && <p className="alert" role="alert">USB recovery: {health.recovery === 'retrying' ? 'retrying' : 'failed'}.</p>}
      </header>
      {liveData && <>
        <div className="mobile-frequency">
          <div className="mobile-spread mobile-label"><span>{down && frequency ? `Last ${frequencyLabel.toLowerCase()}` : frequencyLabel}</span>
            <span>{system?.protocol || 'Awaiting system'}</span></div>
          <p className="freq" aria-label="Frequency">{mhz(frequency)}{Boolean(frequency) && <small>MHz</small>}</p>
        </div>
        {ids.length > 0 && <div className="mobile-readout"><Readout label={down ? 'Last system' : 'System'} items={ids} /></div>}
      </>}
    </section>
    {(liveData || audio) && <section className="mobile-activity" aria-labelledby="current-calls-title">
      <Head title={audioOnly ? 'Currently audible' : 'Current calls'} id="current-calls-title">
        {calls.length > 0 && `${calls.length} ${audioOnly ? 'playing' : anonymous ? 'shown' : 'on air'}`}
      </Head>
      {calls.length === 0 && anonymous === 0 ? empty : <div className="mobile-call-list">
        {calls.map((call, index) => {
          const privateCall = call.kind === 3 || call.kind === 'private';
          const alias = (!privateCall && call.tg_id !== undefined && names[call.tg_id]) || call.tg_text;
          const source = typeof call.src_id === 'number' && call.src_id > 0 ? call.src_id : undefined;
          const sourceName = call.src_label || call.src_text;
          const encrypted = encryption && call.enc === true;
          const slot = call.slot === undefined ? 'Call' : `Slot ${call.slot + 1}`;
          return <article className={`current-call${encrypted ? ' encrypted' : ''}`} key={call.callId ?? call.slot ?? index} aria-label={audioOnly ? undefined : slot}>
            <div className="mobile-spread current-call-meta">
              <span>{audioOnly ? (privateCall ? 'Private audio' : 'Group audio') : `${slot}${call.protocol_label ? ` · ${call.protocol_label}` : ''}`}</span>
              {encrypted ? <EncryptionFlag decrypted={call.decrypted === true} /> : <span className="mobile-link"><i className="lamp" aria-hidden="true" />{audioOnly ? 'Audible' : 'Receiving'}</span>}
            </div>
            {alias && alias !== String(call.tg_id) && <h3>{alias}</h3>}
            <dl>
              <div><dt>{privateCall ? 'Destination radio' : 'Talkgroup'}</dt><dd><strong>{call.tg_id ?? '—'}</strong></dd></div>
              {liveData && <div><dt>Transmitting radio</dt><dd><strong>{source ?? '—'}</strong>
                {source && sourceName && sourceName !== String(source) && <small>{sourceName}</small>}</dd></div>}
            </dl>
            {encrypted && <div className="mobile-encryption-detail">
              {call.decrypted !== true && <span className="muted">No audio</span>}
              {liveData && <EncryptionDetail call={call} />}
            </div>}
          </article>;
        })}
      </div>}
      {(anonymous > 0 || (liveData && !encryption)) && <EncryptionStatus hidden={anonymous} decrypted={decrypted} reserve={liveData} />}
    </section>}
  </>;
}

const plotOptions: [RemotePlot, string][] = [['spectrum', 'Spectrum'], ['waterfall', 'Waterfall'], ['constellation', 'Constellation'], ['eye', 'Eye']];

function MobileSignal() {
  const [plot, setPlot] = useState<RemotePlot>('spectrum');
  const snr = useRemote((state) => state.live.metrics?.snr_db);
  return <>
    <Head title="Decoder plots">{typeof snr === 'number' && `SNR ${snr.toFixed(1)} dB`}</Head>
    <div className="mobile-plot-selector" role="group" aria-label="Plot selector">
      {plotOptions.map(([id, title]) => <button key={id} type="button" className="btn" aria-pressed={plot === id} onClick={() => setPlot(id)}>{title}</button>)}
    </div>
    <RemoteSignal plot={plot} />
  </>;
}

function ActiveCallActions({ target, encryption }: { target: ReceiverTarget; encryption: boolean }) {
  const { live, names } = useRemote();
  if (live.status?.trunking !== true) return null;
  const calls = live.calls.filter((call) => call.state === 2 && call.kind === 2 && call.tg_id > 0
    && (call.slot === 0 || call.slot === 1) && (encryption || call.enc !== true));
  if (!calls.length) return null;
  return <details className="mobile-details">
    <summary><span>Active call actions</span><span className="mono muted">{calls.length}</span></summary>
    <div className="mobile-details-body">{calls.map((call) => <div className="mobile-spread" key={call.callId ?? call.slot}>
      <p>{callTarget(call, names)} <small className="mono muted">· Slot {Number(call.slot) + 1}</small></p>
      <RemoteCallControls slot={call.slot} talkgroup={call.tg_id} target={target} />
    </div>)}</div>
  </details>;
}

function Listen({ theme, mode, permissions }: { theme: ThemeSettings; mode: BandwidthMode; permissions: readonly Permission[] }) {
  const { audio, live } = modeView(mode, permissions);
  const allowAudio = permissions.includes('audio.listen');
  const allowLive = permissions.includes('live.view') || permissions.includes('live.spectrum');
  const talkgroups = allowLive || allowAudio || permissions.includes('history.events');
  const bandwidth = modes.filter(([id]) => (id !== 'audio' || allowAudio) && (id !== 'text' || allowLive || permissions.includes('history.events')));
  return <>
    {audio && <AudioSection mobile />}
    {talkgroups && <TalkgroupPicker allowAudio={audio} mobile />}
    <section aria-labelledby="mobile-display-title">
      <Head title="Display and session" id="mobile-display-title" />
      {(allowLive || allowAudio) && <Row label="Bandwidth"><select value={mode} onChange={(event) => setMode(event.target.value as BandwidthMode)}>
        {bandwidth.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></Row>}
      {live && <details className="mobile-details"><summary><span>Local alerts</span></summary><div className="mobile-details-body"><AlertSection mobile /></div></details>}
      <ReceiverPicker />
      <ThemePicker theme={theme.theme} onChange={theme.setTheme} />
      {permissions.includes('members.manage') && <RemoteInviteShare />}
      <div className="mobile-setting mobile-spread"><span>Remote connection</span><button type="button" className="btn mobile-disconnect" onClick={disconnect}>Disconnect</button></div>
    </section>
  </>;
}

function ConnectedRemote({ theme }: { theme: ThemeSettings }) {
  const role = useRemote((state) => state.role);
  const mode = useRemote((state) => state.mode);
  const health = useRemote((state) => state.health);
  const receivers = useRemote((state) => state.receivers);
  const switchingReceiver = useRemote((state) => state.switchingReceiver);
  const permissions = role?.permissions ?? [];
  const allowAudio = permissions.includes('audio.listen');
  const allowLive = permissions.includes('live.view') || permissions.includes('live.spectrum');
  const historyEvents = permissions.includes('history.events');
  const incompatibleMode = (mode === 'audio' && !allowAudio && (allowLive || historyEvents))
    || (mode === 'text' && allowAudio && !allowLive && !historyEvents);
  const show = modeView(mode, permissions);
  const encryption = permissions.includes('live.encryption');
  const browseEvents = mode !== 'audio' && historyEvents;
  const mayBrowseRecordings = permissions.includes('history.recordings');
  const manageSession = permissions.includes('control.session') && Boolean(health?.controls?.session && (health.up || health.controls.session.armed));
  const receiverMatches = !receivers || receivers.current === health?.receiver.id;
  const control = health && receiverMatches && !switchingReceiver && (manageSession || permissions.includes('control.lists')
    || (health.up && (permissions.includes('control.tune') || permissions.includes('control.trunking'))));
  const [recordingsAvailable, setRecordingsAvailable] = useState(false);
  const [requested, setRequested] = useState<Tab>('live');
  const allowed: Tab[] = ['live'];
  if (show.spectrum) allowed.push('signal');
  if (browseEvents || (mayBrowseRecordings && recordingsAvailable)) allowed.push('history');
  if (control) allowed.push('controls');
  allowed.push('listen');
  const selected = allowed.includes(requested) ? requested : 'live';
  const receiver = receivers?.list.find(({ id }) => id === receivers.current);
  const name = receiver?.name ?? health?.receiver.name ?? 'Remote receiver';
  const target = health && receiverMatches ? { receiver: health.receiver.id, selection: receivers?.selection ?? 0 } : undefined;
  const receiverKey = target && `${target.receiver}:${target.selection}`;
  const main = useRef<HTMLElement>(null);
  const tablist = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const currentTab = tablist.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (selected !== requested) {
      setRequested(selected);
      const focused = document.activeElement;
      if (focused === document.body || (focused instanceof HTMLElement && focused.closest('[hidden]'))) currentTab?.focus();
    }
    if (main.current) main.current.scrollTop = 0;
    if (selected === 'history') main.current?.querySelector('#mobile-panel-history .recordings-scroll')?.scrollTo(0, 0);
    currentTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [requested, selected]);

  // Keep a saved bandwidth preference from hiding the only data a new role receives.
  useLayoutEffect(() => {
    if (incompatibleMode) setMode('full');
  }, [incompatibleMode]);

  useLayoutEffect(() => {
    if (!mayBrowseRecordings) setRecordingsAvailable(false);
  }, [mayBrowseRecordings]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    const last = allowed.length - 1;
    const index = allowed.indexOf(selected);
    const keys: Record<string, number | undefined> = { Home: 0, End: last, ArrowLeft: (index + last) % allowed.length, ArrowRight: (index + 1) % allowed.length };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setRequested(allowed[next]);
    tablist.current?.querySelectorAll('button')[next]?.focus();
  }

  const history = (recordings: ReactNode) => <div className="page mobile-view">
    <MobileHeading name={name} title="History" />
    {selected === 'history' && browseEvents && <History />}
    {recordings}
  </div>;

  return <>
    <nav className="mobile-navigation" aria-label="Remote client views">
      <div ref={tablist} className="mobile-tablist" role="tablist" aria-label="Remote client views">
        {allowed.map((tab) => <button key={tab} id={`mobile-tab-${tab}`} type="button" role="tab" aria-selected={selected === tab}
          aria-controls={`mobile-panel-${tab}`} tabIndex={selected === tab ? 0 : -1} onClick={() => setRequested(tab)} onKeyDown={navigate}>
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={tabs[tab].path} /></svg>
          <span>{tabs[tab].label}</span>
        </button>)}
      </div>
    </nav>
    <main ref={main} className="mobile-content" aria-label="Remote client">
      {allowed.filter((tab) => tab !== 'history').map((tab) => <div key={tab} id={`mobile-panel-${tab}`} role="tabpanel"
        aria-labelledby={`mobile-tab-${tab}`} tabIndex={0} hidden={selected !== tab}>
        {tab === 'live' && selected === 'live' && <MobileLive name={name} liveData={show.live} audio={show.audio} metrics={show.metrics} encryption={encryption} />}
        {tab !== 'live' && (selected === tab || tab === 'listen') && <div className="page mobile-view">
          <MobileHeading name={name} title={tabs[tab].label} />
          {tab === 'listen' && <Listen theme={theme} mode={mode} permissions={permissions} />}
          {tab === 'signal' && <MobileSignal key={receiverKey} />}
          {tab === 'controls' && health && target && <RemoteControls key={receiverKey} mobile permissions={permissions} health={health} target={target}>
            <ActiveCallActions target={target} encryption={encryption} />
          </RemoteControls>}
        </div>}
      </div>)}
      {(browseEvents || mayBrowseRecordings) && <div id="mobile-panel-history" role="tabpanel" aria-labelledby="mobile-tab-history" tabIndex={0} hidden={selected !== 'history'}>
        <RemoteRecordings onAvailability={setRecordingsAvailable} visible={selected === 'history'}>{history}</RemoteRecordings>
      </div>}
    </main>
  </>;
}

export function MobileRemote() {
  const theme = useTheme();
  const role = useRemote((state) => state.phase === 'connected' ? state.role?.name : undefined);
  return <div className="mobile-remote" data-connected={Boolean(role)}>
    <header className="topbar">
      <span className="wordmark"><BrandMark />DSDWEB</span><span className="mobile-mode mobile-label">Remote client</span>
      {!role && <a className="tag" href="/docs/" target="_blank" rel="noopener">Docs</a>}
      {role ? <div className="mobile-role mono" role="group" aria-label="Connection"><span>{role}</span></div>
        : <ThemePicker theme={theme.theme} onChange={theme.setTheme} />}
    </header>
    <RemotePage mobile><ConnectedRemote theme={theme} /></RemotePage>
    {defaultAdapter && <footer className="statusbar"><span><Account adapter={defaultAdapter} theme={theme.theme} applyTheme={theme.applyRemote} /></span></footer>}
  </div>;
}
