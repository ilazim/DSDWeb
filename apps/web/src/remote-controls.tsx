// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes } from '@dsdweb/engine';
import type { Health, Permission, ReceiverTarget } from '@dsdweb/remote';
import { useState, type ReactNode } from 'react';
import { requestLock, sendCommand, useRemote } from './remote-client';
import { Head, mhz, Outcome, Row, useRunner } from './ui';

function LockBar({ manage, target, mobile }: { manage: boolean; target: ReceiverTarget; mobile?: boolean }) {
  const lock = useRemote((state) => state.lock);
  const { busy, error, run } = useRunner();
  if (!lock) return null;
  const mine = lock.holder?.you === true;
  return <div className={mobile ? 'lock mobile-lock' : 'lock'} aria-label="Control lock">
    {mobile && <Head title="Control lock" />}
    <div className="lock-description">
      {mobile && <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="5" y="10" width="14" height="11" rx="1" /><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3" />
      </svg>}
      <div>
        <p className="note" role="status" aria-label="Control lock holder">
          {lock.holder ? (mine ? 'You hold the control lock.' : <>Control lock held by <strong>{lock.holder.name}</strong>.</>) : 'Control lock is free.'}
          {lock.requests.length > 0 && ` Requested by ${lock.requests.join(', ')}.`}
        </p>
        {mobile && <p className="muted">{mine ? 'Changes affect the shared receiver.' : lock.holder ? 'Request the lock to make changes.' : 'The first command takes the lock.'}</p>}
      </div>
    </div>
    <div className="btns">
      {mine ? <button type="button" className="btn small" disabled={busy} onClick={() => void run(async () => { await requestLock('release', target); }, 'Lock released.')}>Release lock</button>
        : <button type="button" className="btn small" disabled={busy} onClick={() => void run(async () => { await requestLock('request', target); }, 'Lock requested.')}>{lock.holder ? 'Request lock' : 'Take lock'}</button>}
      {manage && !mine && <button type="button" className="btn small" disabled={busy} onClick={() => void run(async () => { await requestLock('takeover', target); }, 'You took the lock.')}>Take over</button>}
    </div>
    <Outcome message="" error={error} />
  </div>;
}

type Send = (command: string, params: Record<string, unknown> | undefined, message: string) => void;

function GainPpm({ disabled, send }: { disabled: boolean; send: Send }) {
  const [gain, setGain] = useState('0');
  const [ppm, setPpm] = useState('0');
  return <>
    <form onSubmit={(event) => { event.preventDefault(); send('rtl_set_gain', { value: Number(gain) }, 'Gain change sent.'); }}>
      <Row label="Gain"><select value={gain} disabled={disabled} onChange={(event) => setGain(event.target.value)}>
        <option value="0">Auto</option>
        {Array.from({ length: 49 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} dB</option>)}
      </select></Row>
      <button className="btn" type="submit" disabled={disabled}>Set gain</button>
    </form>
    <form onSubmit={(event) => { event.preventDefault(); send('rtl_set_ppm', { value: Number(ppm) }, 'PPM change sent.'); }}>
      <Row label="PPM"><input type="number" min={-300} max={300} step={1} required disabled={disabled} value={ppm}
        onChange={(event) => setPpm(event.target.value)} /></Row>
      <div className="btns">
        <button className="btn" type="submit" disabled={disabled}>Set PPM</button>
        <button className="btn" type="button" disabled={disabled} onClick={() => send('rtl_set_auto_ppm', { value: 1 }, 'Automatic PPM enabled.')}>Automatic PPM</button>
      </div>
    </form>
  </>;
}

function Lists({ disabled, send }: { disabled: boolean; send: Send }) {
  const [kind, setKind] = useState('import_group_list');
  const [csv, setCsv] = useState('');
  return <form onSubmit={(event) => { event.preventDefault(); send(kind, { csv }, 'List update sent.'); }}>
    <Head title="Receiver lists" />
    <Row label="List type"><select value={kind} disabled={disabled} onChange={(event) => { setKind(event.target.value); setCsv(''); }}>
      <option value="import_group_list">Talkgroup list</option><option value="import_channel_map">Channel map</option>
    </select></Row>
    <textarea className="code" aria-label="List CSV" value={csv} rows={4} maxLength={64 * 1024} disabled={disabled} spellCheck={false}
      placeholder={kind === 'import_group_list' ? 'id,mode,name' : 'channel_number,frequency_hz,name,mode'} onChange={(event) => setCsv(event.target.value)} />
    <div className="btns">
      <button className="btn" type="submit" disabled={disabled || !csv.trim()}>Replace receiver list</button>
      <button className="btn" type="button" disabled={disabled} onClick={() => send(`${kind}_clear`, undefined, 'List clear sent.')}>Clear receiver list</button>
    </div>
    <p className="note">Changes apply to this receiver and carry over to its next start while the host tab stays open.</p>
  </form>;
}

function Session({ health, disabled, send, mobile }: { health: Health; disabled: boolean; send: Send; mobile?: boolean }) {
  const session = health.controls?.session;
  const [mode, setMode] = useState('');
  if (!session) return null;
  return <>
    <Head title="Decoder session" />
    <div className="btns">
      {(!mobile || (session.armed && !health.up)) && <button className="btn" type="button" disabled={disabled || !session.armed || health.up}
        onClick={() => send('session.start', undefined, 'Decoder started.')}>Start decoder</button>}
      {(!mobile || health.up) && <button className="btn" type="button" disabled={disabled || !health.up} onClick={() => send('quit', undefined, 'Decoder stopped.')}>Stop decoder</button>}
    </div>
    {(!mobile || session.armed) && <form onSubmit={(event) => { event.preventDefault(); send('session.set_mode', { mode }, 'Decode mode changed.'); }}>
      <Row label="Remote decode mode"><select value={mode} disabled={disabled || !session.armed} onChange={(event) => setMode(event.target.value)}>
        <option value="">{Object.entries(voiceModes).find(([id]) => id === session.mode)?.[1].label ?? 'Select mode'} (current)</option>
        {Object.entries(voiceModes).map(([id, preset]) => <option key={id} value={id} disabled={'requiresIq' in preset && !session.iq}>{preset.label}</option>)}
      </select></Row>
      <button className="btn" type="submit" disabled={disabled || !session.armed || !mode}>Apply decode mode</button>
    </form>}
    {!session.armed && <p className="note">The host must allow remote start and mode changes for this receiver.</p>}
  </>;
}

export function RemoteControls({ permissions, health, target, mobile, children }: {
  permissions: readonly Permission[]; health: Health; target: ReceiverTarget; mobile?: boolean; children?: ReactNode;
}) {
  const [frequency, setFrequency] = useState('');
  const [hold, setHold] = useState('');
  const lock = useRemote((state) => state.lock);
  const trunkingEnabled = useRemote((state) => state.live.status?.trunking);
  const controlFrequency = useRemote((state) => state.live.system?.cc_freq_hz as number | undefined);
  const switching = useRemote((state) => state.switchingReceiver);
  const { busy, message, error, run } = useRunner();
  const tune = permissions.includes('control.tune');
  const trunking = permissions.includes('control.trunking');
  const lists = permissions.includes('control.lists');
  const session = permissions.includes('control.session') && (!mobile || (health.controls?.session && (health.up || health.controls.session.armed)));
  if (!tune && !trunking && !lists && !session) return null;
  const disabled = busy || switching || Boolean(lock?.holder && !lock.holder.you) || Boolean(health.controls?.session?.busy);
  const runningDisabled = disabled || !health.up;
  const send: Send = (command, params, success) => void run(async () => { await sendCommand(command, params, target); }, success);
  const frequencyHz = Math.round(Number(frequency) * 1e6);
  const validFrequency = frequencyHz >= 1 && frequencyHz <= 6_000_000_000;
  const tuneForm = <form onSubmit={(event) => {
    event.preventDefault();
    if (mobile && (runningDisabled || !validFrequency)) return;
    send('rtl_set_freq', { value: frequencyHz }, 'Tune sent.');
  }}>
    {mobile && <div className="mobile-tune-label mobile-spread">
      <label htmlFor="mobile-frequency">Tune frequency</label>{controlFrequency ? <span className="mono muted">CC {mhz(controlFrequency)} MHz</span> : null}
    </div>}
    {mobile ? <div className="mobile-tune-row">
      <div className="mobile-tune-input"><input id="mobile-frequency" type="text" inputMode="decimal" aria-label="Frequency (MHz)"
        value={frequency} placeholder="Enter frequency" onChange={(event) => setFrequency(event.target.value)} disabled={runningDisabled} />
        <span aria-hidden="true">MHz</span></div>
      {validFrequency && <button className="btn go" type="submit" disabled={runningDisabled}>Tune</button>}
    </div> : <>
      <Row label="Frequency"><input type="text" inputMode="decimal" aria-label="Frequency (MHz)" value={frequency} placeholder="MHz"
        onChange={(event) => setFrequency(event.target.value)} /></Row>
      <div className="btns single"><button className="btn" type="submit" disabled={runningDisabled || !Number(frequency)}>Tune</button></div>
    </>}
  </form>;
  const trunkButtons = <>
    {(!mobile || trunkingEnabled !== true) && <button type="button" className="btn" disabled={runningDisabled} onClick={() => send('trunk_set', { value: 1 }, 'Trunking on.')}>Enable trunking</button>}
    {(!mobile || trunkingEnabled !== false) && <button type="button" className="btn" disabled={runningDisabled} onClick={() => send('trunk_set', { value: 0 }, 'Trunking off.')}>Disable trunking</button>}
  </>;
  const holdForm = <form onSubmit={(event) => {
    event.preventDefault();
    if (mobile && (runningDisabled || !hold)) return;
    send('tg_hold_set', { value: Number(hold) }, 'Hold queued.');
  }}>
    <Row label="Hold talkgroup"><input type="number" min={1} max={0xffffff} step={1} required value={hold}
      onChange={(event) => setHold(event.target.value)} /></Row>
    <div className="btns">
      {(!mobile || hold) && <button className="btn" type="submit" disabled={runningDisabled || !hold}>Hold</button>}
      <button className="btn" type="button" disabled={runningDisabled} onClick={() => send('tg_hold_set', { value: 0 }, 'Hold release queued.')}>Release hold</button>
    </div>
  </form>;
  if (mobile) return <section aria-label="Receiver controls" className="mobile-controls-panel">
    <LockBar mobile manage={permissions.includes('members.manage')} target={target} />
    {!lock ? <p className="mobile-empty">Waiting for control lock status.</p> : (!lock.holder || lock.holder.you) && <>
      {tune && health.up && <section>
        <Head title="Tuning" />{tuneForm}
        {health.controls?.gainPpm && <details className="mobile-details">
          <summary><span>Gain and PPM</span>{health.input === 'rtl-sdr' && <span className="mono muted">RTL-SDR</span>}</summary>
          <div className="mobile-details-body"><GainPpm disabled={runningDisabled} send={send} /></div>
        </details>}
      </section>}
      {trunking && health.up && <section>
        <Head title="Trunking" />
        <div className="mobile-spread mobile-trunking">
          {typeof trunkingEnabled === 'boolean' && <div><strong>Trunking {trunkingEnabled ? 'enabled' : 'disabled'}</strong>
            <p className="muted">{trunkingEnabled ? 'Follows talkgroup grants' : 'Stays on the tuned frequency'}</p></div>}
          <div className="row-actions">{trunkButtons}</div>
        </div>
        <details className="mobile-details"><summary><span>Hold a talkgroup</span></summary><div className="mobile-details-body">{holdForm}</div></details>
        {children}
      </section>}
      {lists && <section><Lists disabled={disabled} send={send} /></section>}
      {session && <section><Session mobile health={health} disabled={disabled} send={send} /></section>}
    </>}
    <Outcome message={message} error={error} />
  </section>;
  return <section aria-labelledby="remote-controls-title">
    <Head title="Controls" id="remote-controls-title" />
    <LockBar manage={permissions.includes('members.manage')} target={target} />
    {tune && tuneForm}
    {tune && health.controls?.gainPpm && <GainPpm disabled={runningDisabled} send={send} />}
    {trunking && <><div className="btns">{trunkButtons}</div>{holdForm}</>}
    {lists && <Lists disabled={disabled} send={send} />}
    {session && <Session health={health} disabled={disabled} send={send} />}
    <Outcome message={message} error={error} />
  </section>;
}

export function RemoteCallControls({ slot, talkgroup, target }: { slot: 0 | 1; talkgroup: number; target: ReceiverTarget }) {
  const { busy, message, error, run } = useRunner();
  const locked = useRemote((state) => state.switchingReceiver || (state.lock?.holder && !state.lock.holder.you));
  return <>
    <span className="row-actions">
      {([['skip_slot', 'Skip'], ['lockout_slot', 'Lock out']] as const).map(([command, label]) =>
        <button key={command} className="btn small" type="button" disabled={busy || !!locked} onClick={() => void run(async () => {
          await sendCommand(command, { value: slot, talkgroup }, target);
        }, `${label} queued.`)}>{label}</button>)}
    </span>
    <Outcome message={message} error={error} />
  </>;
}
