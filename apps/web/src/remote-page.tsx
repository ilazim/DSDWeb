// SPDX-License-Identifier: GPL-3.0-or-later
import { maxSelectedTalkgroups, remoteEventKey, type AudibleCall, type ReceivePreferences } from '@dsdweb/remote';
import type { CallSlot } from '@dsdweb/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { InternetConnect } from './internet-connect';
import { RemoteInviteShare } from './remote-invite-share';
import { onJoinLink, pendingJoin, type InternetInvite } from './remote-internet';
import { RemotePlots } from './signal-plots';
import { modeView, parseKeywords, parseRadioIds, parseTalkgroups } from './client-rules';
import { RemoteRecordings } from './remote-recordings';
import {
  applyReceivePreferences, chooseReceiver, disconnect, enableNotifications, loadHistory, resumeAudio,
  setMode, setMuted, setRules, setVolume, startRecording, stopRecording, useRemote,
} from './remote-client';
import { RemoteCallControls, RemoteControls } from './remote-controls';
import { EncryptionDetail, EncryptionFlag, EncryptionStatus } from './encryption-flag';
import { unshownEncrypted } from './encryption';
import { eventSource, Head, Outcome, Readout, Row, mhz, useRunner } from './ui';

function Connect({ opened }: { opened?: InternetInvite }) {
  const { phase, error } = useRemote();
  return <div className="page">
    <Head title="Connect to a shared receiver" />
    {phase === 'closed' && <p className="alert" role="alert">{error || 'The connection ended.'}</p>}
    {phase === 'idle' && error && <p className="alert" role="alert">{error}</p>}
    <div className="page-grid">
      <InternetConnect opened={opened} />
    </div>
  </div>;
}

const hex = (value: number, width = 1) => `0x${value.toString(16).toUpperCase().padStart(width, '0')}`;

const modes = [['full', 'Full'], ['low', 'Low'], ['audio', 'Audio only'], ['text', 'Text only']] as const;

function audibleLabel(playing: AudibleCall[], names: Record<number, string>, encrypted = 0) {
  // An encrypted call the role may hear but not be told about is named by nothing: only that one is playing.
  const anonymous = encrypted > 0 ? [encrypted > 1 ? `${encrypted} encrypted calls` : 'Encrypted call'] : [];
  return [...playing.map((call) => call.kind === 'private'
    ? call.tg_text || `Radio ${call.tg_id}`
    : names[call.tg_id] || call.tg_text || `TG ${call.tg_id}`), ...anonymous].join(', ') || 'Silence';
}

function EnableAudio() {
  const suspended = useRemote((state) => state.audio?.state === 'suspended');
  return suspended && <div className="btns single"><button type="button" className="btn go" onClick={() => void resumeAudio()}>Enable audio</button></div>;
}

function AudioSection({ mobile = false }: { mobile?: boolean }) {
  const { audio, stats, playing, playingEncrypted, names, recording, role } = useRemote();
  const canRecord = role?.permissions.includes('audio.record');
  const status: [string, string][] = [
    ['Received', stats?.active ? `${stats.packetsReceived.toLocaleString()} packets` : 'Waiting for audio'],
    ['Concealed', stats?.active ? `${(stats.totalSamples ? stats.concealedSamples / stats.totalSamples * 100 : 0).toFixed(1)} % of samples` : '—'],
    ['Delay', stats?.active ? `${Math.round(stats.totalDelayMs)} ms` : '—'],
  ];
  if (!mobile) status.unshift(['Audible', audibleLabel(playing, names, playingEncrypted)]);
  return <section aria-labelledby="remote-audio-title">
    <Head title="Audio" id="remote-audio-title" />
    {!mobile && <EnableAudio />}
    <Row label="Volume"><span className="remote-volume"><input aria-label="Volume" type="range" min="0" max="1" step="0.01" value={audio?.volume ?? 1}
      onChange={(event) => setVolume(event.target.valueAsNumber)} /> <span className="mono">{Math.round((audio?.volume ?? 1) * 100)}{mobile && '%'}</span></span></Row>
    <Row label="Mute"><span className="check"><input type="checkbox" aria-label="Mute" checked={audio?.muted ?? false} onChange={(event) => setMuted(event.target.checked)} />{audio?.muted ? 'On' : 'Off'}</span></Row>
    <Readout label={mobile ? 'Audio details' : 'Audio status'} items={status} />
    {canRecord && <div className="btns single">{recording.active
      ? <button type="button" className="btn" onClick={() => void stopRecording()}>Stop recording ({(recording.bytes / 1024).toFixed(0)} KiB)</button>
      : <button type="button" className="btn" onClick={() => void startRecording()}>Record audio</button>}</div>}
    {recording.saved && <p className="note" aria-live="polite">Saved {recording.saved} on this device.</p>}
    {recording.error && <p className="alert" role="alert">{recording.error}</p>}
  </section>;
}

function TalkgroupPicker() {
  const { receive, names, observedGroups, live, playing, mode, switchingReceiver } = useRemote();
  const [draft, setDraft] = useState(receive.requested);
  const [numeric, setNumeric] = useState('');
  const [known, setKnown] = useState('');
  const [editError, setEditError] = useState('');
  useEffect(() => { setDraft(receive.requested); setNumeric(''); setKnown(''); setEditError(''); }, [receive.requested]);
  const ids = draft.selection.kind === 'only' ? draft.selection.ids : [];
  const groups = { ...observedGroups, ...names };
  const knownIds = Object.keys(groups).map(Number).filter((id) => !ids.includes(id)).sort((a, b) => a - b);
  const effective = receive.applied?.effectiveSelection;
  const restricted = receive.requested.selection.kind === 'only' && effective?.kind === 'only'
    && effective.ids.length < receive.requested.selection.ids.length;
  const active = mode === 'audio' ? playing.length : live.calls.filter((call) => call.state === 2).length;
  const busy = receive.pending || switchingReceiver;
  const label = (id: number) => groups[id] && groups[id] !== String(id) ? `${groups[id]} (${id})` : `TG ${id}`;
  const setIds = (next: number[]) => setDraft((current) => ({ ...current, selection: { kind: 'only', ids: next } }));
  const add = (value: string) => {
    const id = Number(value);
    if (!/^\d+$/.test(value) || !Number.isInteger(id) || id > 0xffffff) {
      setEditError('Enter a talkgroup between 0 and 16777215.');
      return;
    }
    if (ids.includes(id)) { setEditError('That talkgroup is already selected.'); return; }
    if (ids.length >= maxSelectedTalkgroups) { setEditError(`Select up to ${maxSelectedTalkgroups} talkgroups.`); return; }
    setIds([...ids, id]);
    setNumeric('');
    setKnown('');
    setEditError('');
  };
  return <section aria-labelledby="remote-talkgroups-title">
    <Head title="Talkgroups" id="remote-talkgroups-title">
      <span className="muted">{active} {mode === 'audio' ? 'audible' : 'active'}</span>
    </Head>
    <Row label="Receive"><select aria-label="Receive talkgroups" value={draft.selection.kind} disabled={busy} onChange={(event) => {
      const selection: ReceivePreferences['selection'] = event.target.value === 'only' ? { kind: 'only', ids } : { kind: 'allAllowed' };
      setDraft({ ...draft, selection });
      setEditError('');
    }}><option value="allAllowed">All allowed</option><option value="only">Selected only</option></select></Row>
    {draft.selection.kind === 'only' && <>
      {knownIds.length > 0 && <>
        <Row label="Known group"><select aria-label="Known talkgroup" value={known} onChange={(event) => setKnown(event.target.value)} disabled={busy}>
          <option value="">Choose a group</option>
          {knownIds.map((id) => <option key={id} value={id}>{label(id)}</option>)}
        </select></Row>
        <div className="btns single"><button type="button" className="btn" disabled={!known || busy} onClick={() => add(known)}>Add known group</button></div>
      </>}
      <form onSubmit={(event) => { event.preventDefault(); add(numeric.trim()); }}>
        <Row label="Group ID"><input aria-label="Talkgroup ID" type="text" inputMode="numeric" maxLength={8} placeholder="e.g. 101" value={numeric}
          disabled={busy} onChange={(event) => setNumeric(event.target.value)} /></Row>
        <div className="btns single"><button type="submit" className="btn" disabled={!numeric.trim() || busy}>Add talkgroup</button></div>
      </form>
      {ids.length ? <div className="row-actions" role="group" aria-label="Selected talkgroups">{ids.map((id) =>
        <button type="button" className="btn small" key={id} aria-label={`Remove ${label(id)}`} disabled={busy} onClick={() => {
          setIds(ids.filter((item) => item !== id)); setEditError('');
        }}>{label(id)} ×</button>)}</div> : <p className="note">No talkgroups selected.</p>}
    </>}
    <Row label="Audio mode"><select aria-label="Talkgroup audio mode" value={draft.audioMode} disabled={busy}
      onChange={(event) => setDraft({ ...draft, audioMode: event.target.value === 'mix' ? 'mix' : 'priority' })}>
      <option value="priority">Priority</option><option value="mix">Mix</option>
    </select></Row>
    <div className="btns single"><button className="btn go" type="button" disabled={busy || JSON.stringify(draft) === JSON.stringify(receive.requested)}
      onClick={() => void applyReceivePreferences(draft)}>Apply receive preferences</button></div>
    <Outcome message={receive.pending ? 'Applying…' : receive.applied && !receive.error
      ? (restricted ? 'Applied. Some requested groups are outside your role.' : 'Receive preferences applied.') : ''} error={editError || receive.error} />
  </section>;
}

function RecentAlerts({ mobile = false }: { mobile?: boolean }) {
  const alerts = useRemote((state) => state.alerts);
  return alerts.length > 0 && <>
    {mobile && <Head title="Recent alerts" />}
    <ul className={mobile ? 'lines' : 'note'} aria-label="Recent alerts">
      {alerts.slice(0, 5).map((alert) => <li key={alert.id}>{alert.text}</li>)}
    </ul>
  </>;
}

function AlertSection({ mobile = false }: { mobile?: boolean }) {
  const rules = useRemote((state) => state.rules);
  const [text, setText] = useState(() => rules.talkgroups.join(', '));
  const [radioText, setRadioText] = useState(() => rules.radios.join(', '));
  const [keywordText, setKeywordText] = useState(() => rules.keywords.join(', '));
  const [permission, setPermission] = useState<string>(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  return <section aria-labelledby="remote-alerts-title">
    <Head title="Alerts" id="remote-alerts-title" />
    <Row label="Talkgroups"><input type="text" aria-label="Alert talkgroups" value={text} placeholder="100, 2001"
      onChange={(event) => { setText(event.target.value); setRules({ ...rules, talkgroups: parseTalkgroups(event.target.value) }); }} /></Row>
    <Row label="Radio IDs"><input type="text" aria-label="Alert radio IDs" value={radioText} placeholder="1234, 5678"
      onChange={(event) => { setRadioText(event.target.value); setRules({ ...rules, radios: parseRadioIds(event.target.value) }); }} /></Row>
    <Row label="Keywords"><input type="text" aria-label="Alert keywords" value={keywordText} placeholder="mayday, alarm"
      onChange={(event) => { setKeywordText(event.target.value); setRules({ ...rules, keywords: parseKeywords(event.target.value) }); }} /></Row>
    <Row label="Emergency"><span className="check"><input type="checkbox" aria-label="Alert on emergency" checked={rules.emergency}
      onChange={(event) => setRules({ ...rules, emergency: event.target.checked })} />{rules.emergency ? 'On' : 'Off'}</span></Row>
    {permission !== 'granted' && permission !== 'unsupported' && <div className="btns single">
      <button type="button" className="btn" disabled={permission === 'denied'} onClick={() => void enableNotifications().then(setPermission)}>
        {permission === 'denied' ? 'Notifications blocked' : 'Enable notifications'}</button></div>}
    {!mobile && <RecentAlerts />}
  </section>;
}

function History() {
  const { items, next, loading, error, loaded } = useRemote((state) => state.history);
  return <section aria-labelledby="remote-history-title">
    <Head title="History" id="remote-history-title">{loaded ? items.length : ''}</Head>
    {!loaded && <div className="btns single"><button type="button" className="btn" disabled={loading} onClick={() => void loadHistory()}>Load history</button></div>}
    {loaded && (items.length ? <table className="grid" aria-label="History">
      <thead><tr><th>Time</th><th>Event</th><th>Detail</th></tr></thead>
      <tbody>{items.map((row, index) => <tr key={remoteEventKey(row) ?? index}>
        <td className="muted">{row.event_time ? new Date(row.event_time * 1000).toLocaleTimeString() : '—'}</td>
        <td className="wrap">{row.event || 'Decoder event'}</td>
        <td className="wrap muted">{[eventSource(row), row.tgt_str || (typeof row.target_id === 'number' ? `Target ${row.target_id}` : ''), row.text].filter(Boolean).join(' · ') || '—'}</td>
      </tr>)}</tbody>
    </table> : <p className="empty-row">No earlier events.</p>)}
    {loaded && next !== undefined && <div className="btns single"><button type="button" className="btn" disabled={loading} onClick={() => void loadHistory(true)}>Older events</button></div>}
    {error && <p className="alert" role="alert">{error}</p>}
  </section>;
}

const inputs = { none: 'No input', wav: 'WAV file', iq: 'I/Q replay', 'rtl-sdr': 'RTL-SDR', bridge: 'Network bridge', microphone: 'Microphone' };

function ReceiverHealth() {
  const { health, receivers, lastDecodeAt } = useRemote();
  const { busy, error, run } = useRunner();
  return <>
    {receivers && receivers.list.length > 1 && <Row label="Receiver">
      <select aria-label="Select receiver" value={receivers.current} disabled={busy}
        onChange={(event) => { const id = event.target.value; void run(() => chooseReceiver(id), ''); }}>
        {receivers.list.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </Row>}
    {health && <Readout label="Receiver health" items={[
      ['Receiver', <span className={health.up ? 'ok' : 'muted'}>{health.receiver.name} · {health.up ? 'Up' : 'Down'}</span>],
      ...(health.recovery ? [['USB recovery', health.recovery === 'retrying' ? 'Retrying' : 'Failed']] satisfies [string, string][] : []),
      ['Input', inputs[health.input]], ['Last decode', lastDecodeAt === undefined ? '—' : new Date(lastDecodeAt).toLocaleTimeString()],
    ]} />}
    {health?.throttled && <p className="alert" role="alert">The host tab is hidden and its timers are being throttled.</p>}
    <Outcome message="" error={error} />
  </>;
}

function MobileDisclosure({ title, caption, children }: { title: string; caption?: string; children: ReactNode }) {
  return <details className="mobile-disclosure">
    <summary><span>{title}</span>{caption && <span className="mobile-disclosure-caption">{caption}</span>}</summary>
    <div className="mobile-disclosure-content">{children}</div>
  </details>;
}

type MobileCall = Partial<Pick<CallSlot, 'slot' | 'tg_id' | 'tg_text' | 'protocol_label' | 'src_id' | 'src_text' | 'src_label'>> & {
  callId?: string;
  kind?: CallSlot['kind'] | AudibleCall['kind'];
  enc?: boolean;
  decrypted?: boolean;
  enc_alg?: number;
  enc_kid?: number;
};

function CurrentCalls({ calls, names, showSource, quiet, hiddenEncrypted = 0 }: {
  calls: readonly MobileCall[]; names: Record<number, string>; showSource: boolean; quiet?: ReactNode; hiddenEncrypted?: number;
}) {
  return <section aria-labelledby="current-calls-title">
    <Head title="Current calls" id="current-calls-title" />
    {quiet}
    {calls.length === 0 && hiddenEncrypted === 0 && <p className="empty-row">No current calls.</p>}
    {calls.map((call, index) => {
      const privateCall = call.kind === 3 || call.kind === 'private';
      const groupName = (!privateCall && call.tg_id !== undefined ? names[call.tg_id] : undefined) || call.tg_text;
      // An audible frame carries no source. Never infer a transmitting radio from aliases or the call target.
      const source = typeof call.src_id === 'number' && call.src_id > 0 ? call.src_id : undefined;
      const sourceName = call.src_label || call.src_text;
      const slot = call.slot === undefined ? 'Call' : `Slot ${call.slot + 1}`;
      return <article className="current-call" key={call.callId ?? call.slot ?? index} aria-label={slot}>
        <p className="current-call-meta">{slot}{call.protocol_label && ` · ${call.protocol_label}`}</p>
        {call.enc === true && <div className="enc-cell"><EncryptionFlag decrypted={call.decrypted === true} /><EncryptionDetail call={call} /></div>}
        <dl>
          <div>
            <dt>{privateCall ? 'Destination radio' : 'Talkgroup'}</dt>
            <dd><strong>{call.tg_id ?? '—'}</strong>{groupName && groupName !== String(call.tg_id) && <small>{groupName}</small>}</dd>
          </div>
          {showSource && <div>
            <dt>Radio ID <small>· Transmitting</small></dt>
            <dd><strong>{source ?? '—'}</strong>{source && sourceName && sourceName !== String(source) && <small>{sourceName}</small>}</dd>
          </div>}
        </dl>
      </article>;
    })}
  </section>;
}

function View({ mobile }: { mobile: boolean }) {
  const { role, live, mode, names, receivers, health, playing, playingEncrypted } = useRemote();
  const permissions = role?.permissions ?? [];
  const targetReceiver = health && { receiver: health.receiver.id, selection: receivers?.selection ?? 0 };
  const receiverKey = targetReceiver && `${targetReceiver.receiver}:${targetReceiver.selection}`;
  const trunking = health?.up && live.status?.trunking === true && permissions.includes('control.trunking');
  const show = modeView(mode, permissions);
  const seeLive = show.live;
  const snr = live.metrics?.snr_db;
  const target = (call: Record<string, any>) => {
    if (typeof call.tg_id !== 'number') return call.tg_text || '—';
    if (call.kind === 3 || call.kind === 'private') return call.tg_text || `Radio ${call.tg_id}`;
    return names[call.tg_id] ? `${names[call.tg_id]} (${call.tg_id})` : `TG ${call.tg_id}`;
  };
  const system = live.system;
  const identity = system?.identity as Record<string, number | string | null | undefined> | undefined;
  const frequency = (system?.vc_freq_hz || system?.center_freq_hz || system?.cc_freq_hz) as number | undefined;
  const part = (key: string, value: string | undefined): [string, string][] => value ? [[key, value]] : [];
  const ids: [string, string][] = [
    ...part('Protocol', system?.protocol as string | undefined),
    ...part('NAC', typeof identity?.nac === 'number' ? hex(identity.nac, 3) : undefined),
    ...part('WACN', typeof identity?.wacn === 'number' ? identity.wacn.toString(16).toUpperCase() : undefined),
    ...part('System ID', typeof identity?.sysid === 'number' ? hex(identity.sysid) : undefined),
    ...part('RFSS', typeof identity?.rfss === 'number' ? String(identity.rfss) : undefined),
    ...part('Site', typeof identity?.site === 'number' ? String(identity.site) : undefined),
  ];
  const identityPanel = <>
    <Head title="Remote receiver" id="remote-system-title">
      {!mobile && <span className="muted">{role?.name}</span>}
      <button type="button" className="btn small" onClick={() => void disconnect()}>Disconnect</button>
    </Head>
    <Readout label="Connection" items={[['Role', role?.name ?? '—']]} />
    <ReceiverHealth />
  </>;
  const bandwidth = <div className="btns" role="group" aria-label="Bandwidth">{modes.map(([id, label]) =>
    <button key={id} type="button" className="btn" aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>)}</div>;
  const readout = seeLive ? <>
    <div className="freq" aria-label="Frequency">{frequency ? mhz(frequency, 6) : '———.———'}{mobile && Boolean(frequency) && <small> MHz</small>}</div>
    <Readout label="System" items={ids.length ? ids : [['System', 'Waiting for data']]} />
    {show.metrics && snr !== undefined && <Readout label="Signal" items={[['SNR', `${Number(snr).toFixed(1)} dB`]]} />}
  </> : <p className="empty-row">{mode === 'audio' ? 'Audio only: live data is off.' : 'This role has no live view.'}</p>;
  const plots = show.spectrum && <RemotePlots spectrum={live.spectrum} waterfall={live.waterfall} constellation={live.constellation}
    eye={live.eye} samplesPerSymbol={live.eyeSamplesPerSymbol} spanHz={live.spectrumSpanHz} centerHz={live.spectrumCenterHz}
    markers={[
      ...(system?.cc_freq_hz ? [{ hz: system.cc_freq_hz as number, kind: 'cc' as const, label: `CC ${mhz(system.cc_freq_hz as number, 4)}` }] : []),
      ...(system?.vc_freq_hz ? [{ hz: system.vc_freq_hz as number, kind: 'vc' as const, label: `VC ${mhz(system.vc_freq_hz as number, 4)}` }] : []),
    ]} />;
  const controls = health && targetReceiver && <RemoteControls key={receiverKey} title={mobile ? 'Receiver controls' : undefined}
    permissions={permissions} health={health} target={targetReceiver} />;
  const talkgroups = (permissions.includes('live.view') || permissions.includes('audio.listen') || permissions.includes('history.events')) && <TalkgroupPicker />;
  const history = mode !== 'audio' && show.history && <History />;
  const callControls = (call: (typeof live.calls)[number]) => trunking && targetReceiver && call.state === 2 && call.kind === 2
    && call.tg_id > 0 && (call.slot === 0 || call.slot === 1)
    ? <RemoteCallControls key={`${receiverKey}:${call.tg_id}`} slot={call.slot} talkgroup={call.tg_id} target={targetReceiver} /> : null;
  // Without Encryption metadata a role is told only that encrypted calls are on air, and whether a key is applied for what it hears.
  // `audio.decrypted` lets it hear them, not learn who is on them. The counts come from `call` frames; in audio-only mode no call
  // frames flow, so the host's anonymous audible count stands in for them.
  const anonymousRole = !permissions.includes('live.encryption');
  const fromAudio = mode === 'audio';
  const hiddenEncrypted = !anonymousRole ? 0 : fromAudio ? playingEncrypted : unshownEncrypted(live.encryption, live.calls);
  const greenEncrypted = !anonymousRole ? 0 : fromAudio ? playingEncrypted : live.encryption?.decrypted ?? 0;
  const quietLine = anonymousRole && (seeLive || show.audio) && <EncryptionStatus hidden={hiddenEncrypted} decrypted={greenEncrypted} reserve />;
  const calls = <>
    <Head title="Calls" id="remote-calls-title" />
    {quietLine}
    {mode !== 'audio' && live.calls.length ? <table className="grid remote-calls" aria-label="Calls">
      <thead><tr><th>Slot</th><th>Proto</th><th>Target</th><th>Source</th><th>Alias</th><th>State</th></tr></thead>
      <tbody>{live.calls.map((call) => {
        const slot = Number(call.slot) + 1;
        return <tr key={String(call.callId ?? call.slot)} aria-label={`Slot ${slot} call`} data-live={call.state === 2}>
          <td>{String(slot).padStart(2, '0')}</td><td>{call.protocol_label || '—'}</td>
          <td>{target(call)}</td><td>{call.src_id || call.src_text || '—'}</td><td className="wrap">{call.src_label || '—'}</td>
          <td className={call.state === 2 ? 'ok' : 'muted'}>{call.state === 2 ? 'Receiving' : 'Last heard'}
            {call.enc === true && <div className="enc-cell"><EncryptionFlag decrypted={call.decrypted === true} /><EncryptionDetail call={call} /></div>}
            {callControls(call)}
          </td>
        </tr>;
      })}</tbody>
    </table> : hiddenEncrypted === 0 && <p className="empty-row">No calls yet.</p>}
  </>;
  const events = <>
    <Head title="Events" id="remote-events-title">{live.events.length}</Head>
    {seeLive && live.events.length ? <table className="grid" aria-label="Events">
      <thead><tr><th>Time</th><th>Event</th><th>Detail</th></tr></thead>
      <tbody>{live.events.slice(0, 50).map((row, index) => <tr key={remoteEventKey(row) ?? index}>
        <td className="muted">{row.event_time ? new Date(row.event_time * 1000).toLocaleTimeString() : '—'}</td>
        <td className="wrap">{row.event || 'Decoder event'}</td>
        <td className="wrap muted">{[eventSource(row), row.tgt_str || (row.target_id ? `Target ${row.target_id}` : ''), row.text].filter(Boolean).join(' · ') || '—'}</td>
      </tr>)}</tbody>
    </table> : <p className="empty-row">{seeLive ? 'No events yet.' : mode === 'audio' ? 'Audio only: live data is off.' : 'This role has no events.'}</p>}
  </>;
  if (mobile) {
    const receiverDown = health?.up === false;
    const active = seeLive && !receiverDown ? live.calls.filter((call) => call.state === 2) : [];
    const lastHeard = seeLive ? live.calls.filter((call) => receiverDown || call.state === 3) : [];
    const actions = active.flatMap((call) => {
      const buttons = callControls(call);
      return buttons ? [<div key={call.callId ?? call.slot}><p className="note">{target(call)} · Slot {Number(call.slot) + 1}</p>{buttons}</div>] : [];
    });
    return <div className="page mobile-receiver">
      <section className="mobile-receiver-status" aria-labelledby="remote-system-title">
        {identityPanel}
        {readout}
        {show.audio && <EnableAudio />}
      </section>
      {permissions.includes('members.manage') && <RemoteInviteShare />}
      {(seeLive || show.audio) && <CurrentCalls calls={seeLive ? active : playing} names={names} showSource={seeLive} quiet={quietLine} hiddenEncrypted={hiddenEncrypted} />}
      <MobileDisclosure title="Controls" caption={modes.find(([id]) => id === mode)?.[1]}>
        {show.audio && <AudioSection mobile />}
        {talkgroups}
        <section aria-labelledby="remote-bandwidth-title"><Head title="Bandwidth" id="remote-bandwidth-title" />{bandwidth}</section>
        {mode !== 'audio' && <AlertSection mobile />}
        {controls}
        {actions.length > 0 && <section aria-labelledby="remote-active-controls-title">
          <Head title="Active call controls" id="remote-active-controls-title" />{actions}
        </section>}
      </MobileDisclosure>
      {show.audio && seeLive && <Readout label="Audio status" items={[['Audible', audibleLabel(playing, names, playingEncrypted)]]} />}
      {lastHeard.length > 0 && <section aria-labelledby="remote-last-heard-title">
        <Head title="Last heard" id="remote-last-heard-title" />
        <ul className="lines">{lastHeard.map((call) => <li key={call.callId ?? call.slot}>
          <span>{target(call)} · Slot {Number(call.slot) + 1}{call.protocol_label && ` · ${call.protocol_label}`}</span>
          {call.src_id > 0 && <span className="muted">Radio {call.src_id}{call.src_label && ` · ${call.src_label}`}</span>}
        </li>)}</ul>
      </section>}
      {mode !== 'audio' && <RecentAlerts mobile />}
      {(show.spectrum || seeLive) && <MobileDisclosure title={show.spectrum ? 'Signal and events' : 'Events'}>
        {plots}{seeLive && events}
      </MobileDisclosure>}
      {(history || permissions.includes('history.recordings')) && <MobileDisclosure title={history && permissions.includes('history.recordings')
        ? 'History and recordings' : history ? 'History' : 'Recordings'}>
        {history}<RemoteRecordings />
      </MobileDisclosure>}
    </div>;
  }
  return <div className="page"><div className="page-grid">
    <section aria-labelledby="remote-system-title">{identityPanel}{bandwidth}{readout}{plots}{controls}</section>
    <section aria-labelledby="remote-calls-title">
      {show.audio && <AudioSection />}
      {talkgroups}
      {mode !== 'audio' && <AlertSection />}
      {history}<RemoteRecordings />
      {calls}{events}
    </section>
  </div></div>;
}

export function RemotePage({ invite, mobile = false }: { invite?: InternetInvite; mobile?: boolean }) {
  const phase = useRemote((state) => state.phase);
  const [fromHash, setFromHash] = useState<InternetInvite>();
  // Works wherever the page is mounted (desktop tab or the remote-only client): a link opened in an open tab redeems at once.
  useEffect(() => onJoinLink(setFromHash), []);
  return phase === 'connected' ? <View mobile={mobile} /> : <Connect opened={fromHash ?? invite ?? pendingJoin()} />;
}
