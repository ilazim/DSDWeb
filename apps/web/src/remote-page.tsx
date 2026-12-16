// SPDX-License-Identifier: GPL-3.0-or-later
import { keyFingerprint, maxSelectedTalkgroups, remoteEventKey, type ReceivePreferences } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { InternetConnect } from './internet-connect';
import { QrCode } from './qr-code';
import { internetAvailable, onJoinLink, pendingJoin, type InternetInvite } from './remote-internet';
import { RemotePlots } from './signal-plots';
import { modeView, parseKeywords, parseRadioIds, parseTalkgroups } from './client-rules';
import { RemoteRecordings } from './remote-recordings';
import {
  applyReceivePreferences, checkInvite, chooseReceiver, completeWithAnswer, createOffer, disconnect, enableNotifications, forgetSavedReceiver, loadHistory, loadSavedReceiver, resumeAudio,
  setMode, setMuted, setRules, setVolume, startRecording, stopRecording, useRemote, type SavedReceiver,
} from './remote-client';
import { RemoteCallControls, RemoteControls } from './remote-controls';
import { eventSource, Head, Outcome, Readout, Row, mhz, useRunner } from './ui';

const deviceKey = 'dsdweb.remote.device-name';
const defaultName = () => { try { return localStorage.getItem(deviceKey) ?? 'Browser'; } catch { return 'Browser'; } };

function Connect({ opened }: { opened?: InternetInvite }) {
  const { phase, error, offerCode, invite } = useRemote();
  const [text, setText] = useState('');
  const [name, setName] = useState(defaultName);
  const [answer, setAnswer] = useState('');
  const [saved, setSaved] = useState<SavedReceiver | undefined>(loadSavedReceiver);
  const [fingerprint, setFingerprint] = useState('');
  // A device that already paired offline goes straight back to that flow; otherwise the invite box leads.
  const [offline, setOffline] = useState(() => !internetAvailable || Boolean(loadSavedReceiver()));
  const check = useRunner();
  const hostKey = invite?.host ?? saved?.host;
  useEffect(() => { setFingerprint(''); if (hostKey) void keyFingerprint(hostKey).then(setFingerprint); }, [hostKey]);
  const begin = (source: Parameters<typeof createOffer>[0]) => {
    try { localStorage.setItem(deviceKey, name); } catch { /* Storage may be disabled. */ }
    return createOffer(source, name);
  };

  return <div className="page">
    <div className="page-grid">
      {internetAvailable && <InternetConnect opened={opened} />}
      <section aria-labelledby="connect-title">
        <Head title={offline ? 'Connect to a shared receiver' : 'Offline pairing'} id="connect-title" />
        {phase === 'closed' && <p className="alert" role="alert">{error || 'The connection ended.'}</p>}
        {phase === 'idle' && error && <p className="alert" role="alert">{error}</p>}
        {internetAvailable && !offline && <button type="button" className="btn" disabled={phase === 'connecting'} onClick={() => setOffline(true)}>Pair without internet</button>}
        {offline && <>
        {saved && phase !== 'offered' && <>
          <Readout label="Saved receiver" items={[['Receiver', saved.label || 'Unnamed'], ['Key', fingerprint || '…']]} />
          <div className="btns">
            <button type="button" className="btn" onClick={() => void begin({ saved })}>Reconnect</button>
            <button type="button" className="btn" onClick={() => { forgetSavedReceiver(); setSaved(undefined); }}>Forget</button>
          </div>
        </>}
        {phase !== 'offered' && phase !== 'connecting' && <form onSubmit={(event) => {
          event.preventDefault();
          void check.run(async () => { await begin({ invite: await checkInvite(text) }); }, 'Offer created.');
        }}>
          <textarea className="code" aria-label="Invite" rows={4} value={text} spellCheck={false} placeholder="Paste the invite from the receiver's owner"
            onChange={(event) => setText(event.target.value)} />
          <Row label="Device name"><input type="text" aria-label="Device name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} /></Row>
          <div className="btns single"><button className="btn go" type="submit" disabled={check.busy || !text.trim() || !name.trim()}>Create offer</button></div>
        </form>}
        <Outcome message="" error={check.error} />
        </>}
      </section>

      {offline && <section aria-labelledby="offer-title">
        <Head title="Offer and answer" id="offer-title" />
        {(phase === 'offered' || phase === 'connecting') && invite && <Readout label="Receiver" items={[
          ['Receiver', invite.label || 'Unnamed'], ['Key', fingerprint || '…'], ['Role', invite.role],
        ]} />}
        {phase === 'offered' || phase === 'connecting' ? <>
          <p className="note">1. Give this offer code to the receiver's owner. 2. Paste the answer code they give back.</p>
          <textarea className="code" aria-label="Offer code" readOnly rows={4} value={offerCode} onFocus={(event) => event.currentTarget.select()} />
          <div className="btns single"><button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(offerCode)}>Copy offer</button></div>
          <QrCode text={offerCode} label="Offer QR code" />
          <textarea className="code" aria-label="Answer code" rows={4} value={answer} spellCheck={false} placeholder="Paste the answer code"
            onChange={(event) => setAnswer(event.target.value)} />
          <div className="btns">
            <button type="button" className="btn go" disabled={phase === 'connecting' || !answer.trim()} onClick={() => void completeWithAnswer(answer)}>
              {phase === 'connecting' ? 'Connecting…' : 'Connect'}</button>
            <button type="button" className="btn" onClick={() => void disconnect()}>Cancel</button>
          </div>
          <Outcome message="" error={phase === 'offered' ? error : ''} />
        </> : <p className="empty-row">No offer yet.</p>}
      </section>}
    </div>
  </div>;
}

const hex = (value: number, width = 1) => `0x${value.toString(16).toUpperCase().padStart(width, '0')}`;

const modes = [['full', 'Full'], ['low', 'Low'], ['audio', 'Audio only'], ['text', 'Text only']] as const;

function AudioSection() {
  const { audio, stats, playing, names, recording, role } = useRemote();
  const canRecord = role?.permissions.includes('audio.record');
  const heard = playing.map((call) => call.kind === 'private' ? (call.tg_text || `Radio ${call.tg_id}`)
    : (names[call.tg_id] || call.tg_text || `TG ${call.tg_id}`)).join(', ');
  return <section aria-labelledby="remote-audio-title">
    <Head title="Audio" id="remote-audio-title" />
    {audio?.state === 'suspended' && <div className="btns single"><button type="button" className="btn go" onClick={() => void resumeAudio()}>Enable audio</button></div>}
    <Row label="Volume"><span><input aria-label="Volume" type="range" min="0" max="1" step="0.01" value={audio?.volume ?? 1}
      onChange={(event) => setVolume(event.target.valueAsNumber)} /> <span className="mono">{Math.round((audio?.volume ?? 1) * 100)}</span></span></Row>
    <Row label="Mute"><span className="check"><input type="checkbox" aria-label="Mute" checked={audio?.muted ?? false} onChange={(event) => setMuted(event.target.checked)} />{audio?.muted ? 'On' : 'Off'}</span></Row>
    <Readout label="Audio status" items={[
      ['Audible', heard || 'Silence'],
      ['Received', stats?.active ? `${stats.packetsReceived.toLocaleString()} packets` : 'Waiting for audio'],
      ['Concealed', stats?.active ? `${(stats.totalSamples ? stats.concealedSamples / stats.totalSamples * 100 : 0).toFixed(1)} % of samples` : '—'],
      ['Delay', stats?.active ? `${Math.round(stats.totalDelayMs)} ms` : '—'],
    ]} />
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

function AlertSection() {
  const { rules, alerts } = useRemote();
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
    {alerts.length ? <ul className="note" aria-label="Recent alerts">{alerts.slice(0, 5).map((alert) => <li key={alert.id}>{alert.text}</li>)}</ul> : <p className="empty-row">No alerts yet.</p>}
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

function View() {
  const { role, safetyNumber, live, mode, names, receivers, health } = useRemote();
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
  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="remote-system-title">
        <Head title="Remote receiver" id="remote-system-title">
          <span className="muted">{role?.name}</span>
          <button type="button" className="btn small" onClick={() => void disconnect()}>Disconnect</button>
        </Head>
        <Readout label="Connection" items={[
          ['Role', role?.name ?? '—'], ...(safetyNumber ? [['Safety number', safetyNumber] as [string, string]] : []),
        ]} />
        <ReceiverHealth />
        <div className="btns" role="group" aria-label="Bandwidth">{modes.map(([id, label]) =>
          <button key={id} type="button" className="btn" aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>)}</div>
        {seeLive ? <>
          <div className="freq" aria-label="Frequency">{frequency ? mhz(frequency, 6) : '———.———'}</div>
          <Readout label="System" items={ids.length ? ids : [['System', 'Waiting for data']]} />
          {show.metrics && snr !== undefined && <Readout label="Signal" items={[['SNR', `${Number(snr).toFixed(1)} dB`]]} />}
        </> : <p className="empty-row">{mode === 'audio' ? 'Audio only: live data is off.' : 'This role has no live view.'}</p>}
        {show.spectrum && <RemotePlots spectrum={live.spectrum} waterfall={live.waterfall} constellation={live.constellation}
          eye={live.eye} samplesPerSymbol={live.eyeSamplesPerSymbol} spanHz={live.spectrumSpanHz} centerHz={live.spectrumCenterHz}
          markers={[
            ...(system?.cc_freq_hz ? [{ hz: system.cc_freq_hz as number, kind: 'cc' as const, label: `CC ${mhz(system.cc_freq_hz as number, 4)}` }] : []),
            ...(system?.vc_freq_hz ? [{ hz: system.vc_freq_hz as number, kind: 'vc' as const, label: `VC ${mhz(system.vc_freq_hz as number, 4)}` }] : []),
          ]} />}
        {health && targetReceiver && <RemoteControls key={receiverKey} permissions={permissions} health={health} target={targetReceiver} />}
      </section>
      <section aria-labelledby="remote-calls-title">
        {show.audio && <AudioSection />}
        {(permissions.includes('live.view') || permissions.includes('audio.listen') || permissions.includes('history.events')) && <TalkgroupPicker />}
        {mode !== 'audio' && <AlertSection />}
        {mode !== 'audio' && show.history && <History />}
        <RemoteRecordings />
        <Head title="Calls" id="remote-calls-title" />
        {mode !== 'audio' && live.calls.length ? <table className="grid" aria-label="Calls">
          <thead><tr><th>Slot</th><th>Proto</th><th>Target</th><th>Source</th><th>Alias</th><th>State</th></tr></thead>
          <tbody>{live.calls.map((call) => <tr key={String(call.callId ?? call.slot)} aria-label={`Slot ${Number(call.slot) + 1} call`} data-live={call.state === 2}>
            <td>{String(Number(call.slot) + 1).padStart(2, '0')}</td><td>{call.protocol_label || '—'}</td>
            <td>{target(call)}</td><td>{call.src_id || call.src_text || '—'}</td>
            <td className="wrap">{call.src_label || '—'}</td><td className={call.state === 2 ? 'ok' : 'muted'}>{call.state === 2 ? 'Receiving' : 'Last heard'}
              {trunking && targetReceiver && call.state === 2 && call.kind === 2 && call.tg_id > 0 && (call.slot === 0 || call.slot === 1)
                && <RemoteCallControls key={`${receiverKey}:${call.tg_id}`} slot={call.slot} talkgroup={call.tg_id} target={targetReceiver} />}
            </td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">No calls yet.</p>}
        <Head title="Events" id="remote-events-title">{live.events.length}</Head>
        {seeLive && live.events.length ? <table className="grid" aria-label="Events">
          <thead><tr><th>Time</th><th>Event</th><th>Detail</th></tr></thead>
          <tbody>{live.events.slice(0, 50).map((row, index) => <tr key={remoteEventKey(row) ?? index}>
            <td className="muted">{row.event_time ? new Date(row.event_time * 1000).toLocaleTimeString() : '—'}</td>
            <td className="wrap">{row.event || 'Decoder event'}</td>
            <td className="wrap muted">{[eventSource(row), row.tgt_str || (row.target_id ? `Target ${row.target_id}` : ''), row.text].filter(Boolean).join(' · ') || '—'}</td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">{seeLive ? 'No events yet.' : mode === 'audio' ? 'Audio only: live data is off.' : 'This role has no events.'}</p>}
      </section>
    </div>
  </div>;
}

export function RemotePage({ invite }: { invite?: InternetInvite }) {
  const phase = useRemote((state) => state.phase);
  const [fromHash, setFromHash] = useState<InternetInvite>();
  // Works wherever the page is mounted (desktop tab or the remote-only client): a link opened in an open tab redeems at once.
  useEffect(() => onJoinLink(setFromHash), []);
  return phase === 'connected' ? <View /> : <Connect opened={fromHash ?? invite ?? pendingJoin()} />;
}
