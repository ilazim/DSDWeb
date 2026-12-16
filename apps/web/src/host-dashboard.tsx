// SPDX-License-Identifier: GPL-3.0-or-later
import { defaultReceiverId, maxReceivers, type HostService } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { AudioPanel } from './audio-panel';
import { useHostHealth } from './host-health';
import { LockSection } from './lock-section';
import { RadioNamesPanel } from './radio-names-panel';
import { createReceiver, useReceiver } from './receiver-store';
import { canStoreRecordings } from './recording-panel';
import { receiverAudio } from './remote-host';
import { useReplay } from './replay';
import { SourcePanel } from './source-panel';
import { Head, Readout } from './ui';

const bandwidth = { full: 'Full', low: 'Low', audio: 'Audio only', text: 'Text only' };
const wakeLabel = { held: 'Held', released: 'Released', requesting: 'Requesting', unsupported: 'Unavailable', denied: 'Denied', off: 'Off' };
const candidate = { host: 'Host', srflx: 'srflx', relay: 'Relay', unknown: '—' };
const inputLabel = { none: 'No input', wav: 'WAV file', iq: 'I/Q replay', 'rtl-sdr': 'RTL-SDR', bridge: 'Network bridge', microphone: 'Microphone' };

export function HostDashboard({ service }: { service: HostService }) {
  const { wakeLock, lagMs, throttled } = useHostHealth();
  const [, redraw] = useState(0);
  const enabled = service.enabled;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      await service.refreshPeerStats();
      if (!active) return;
      redraw((n) => n + 1);
      timer = setTimeout(() => void update(), 2000);
    }
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [service, enabled]);
  const clients = service.clientDetails();
  const receivers = service.receivers();
  const now = Date.now();
  return <section aria-labelledby="dashboard-title">
    <Head title="Host dashboard" id="dashboard-title">{clients.length} connected</Head>
    <Readout label="Host health" items={[
      ['Wake Lock', wakeLabel[wakeLock]], ['Event loop lag', enabled ? `${lagMs} ms` : '—'],
    ]} />
    {throttled && <p className="alert" role="alert">This tab is hidden and its timers are being throttled. Audio and data may stall.</p>}
    {receivers.map((receiver) => {
      const audio = receiverAudio(receiver.id);
      const last = receiver.lastDecodeAt;
      return <Readout key={receiver.id} label={receiver.name} items={[
        [receiver.name, `${receiver.up ? 'Up' : 'Down'} · ${inputLabel[receiver.input]}`],
        ...(receiver.recovery ? [['USB recovery', receiver.recovery === 'retrying' ? 'Retrying' : 'Failed']] satisfies [string, string][] : []),
        ['Last decode', last === undefined ? '—' : new Date(last).toLocaleTimeString()],
        ['Audio ring', audio ? `${Math.round(audio.ringFill * 100)} %` : '—'],
        ['Dropped frames', audio ? audio.droppedFrames.toLocaleString() : '—'],
      ]} />;
    })}
    <Head title="Active clients" />
    {clients.length ? <table className="grid" aria-label="Active clients">
      <thead><tr><th>Device name</th><th>Invite name</th><th>Link / RTT</th><th>Audio</th><th /></tr></thead>
      <tbody>{clients.map((client) => {
        const report = client.report && now - client.report.at < 10_000 ? client.report : undefined;
        const peer = client.peer;
        const receiver = receivers.find(({ id }) => id === client.receiver);
        return <tr key={`${client.clientKey}:${client.since}`}>
          <td className="wrap">{client.name}<br /><span className="muted">{client.role.name} · {bandwidth[client.mode]}{receivers.length > 1 && ` · ${receiver?.name}`}</span></td>
          <td className="wrap">{client.inviteName || '—'}</td>
          <td>{candidate[peer?.connection ?? 'unknown']}<br /><span className="muted">{peer?.rttMs === undefined ? '—' : `${peer.rttMs} ms`}</span></td>
          <td className="wrap">{peer?.audioKbps === undefined ? '—' : `${peer.audioKbps} kb/s`}<br />
            <span className="muted">{report ? `${report.delayMs} ms · ${report.concealedPct.toFixed(1)} % concealed` : `${client.delaySeconds} s delay · — concealed`}</span></td>
          <td><button type="button" className="btn small" aria-label={`Disconnect ${client.name}`} onClick={() => service.disconnect(client.clientKey)}>Disconnect</button></td>
        </tr>;
      })}</tbody>
    </table> : <p className="empty-row">Nobody is connected.</p>}
  </section>;
}

export function ExtraReceivers({ service }: { service: HostService }) {
  const [receivers, setReceivers] = useState<{ id: string; number: number }[]>([]);
  function addReceiver() {
    // The number is only a display label. Saved role grants must never follow a reused slot.
    const id = `r${crypto.randomUUID().replaceAll('-', '').slice(0, 31)}`;
    setReceivers((all) => {
      const number = Array.from({ length: maxReceivers - 1 }, (_, index) => index + 2)
        .find((candidate) => !all.some((receiver) => receiver.number === candidate));
      return number === undefined ? all : [...all, { id, number }];
    });
  }
  return <section aria-labelledby="receivers-title">
    <Head title="Receivers" id="receivers-title">{receivers.length + 1}</Head>
    <p className="note">Set up the main receiver in Monitor. Add a receiver here to run another source alongside it.</p>
    <LockSection service={service} receiver={defaultReceiverId} />
    <RadioNamesPanel receiver={defaultReceiverId} store={useReceiver} />
    {receivers.map(({ id, number }) => <ExtraReceiver key={id} id={id} name={`Receiver ${number}`} service={service}
      remove={() => setReceivers((all) => all.filter((receiver) => receiver.id !== id))} />)}
    <div className="btns single"><button className="btn small" type="button" disabled={receivers.length >= maxReceivers - 1}
      onClick={addReceiver}>Add receiver</button></div>
  </section>;
}

function ExtraReceiver({ id, name, service, remove }: { id: string; name: string; service: HostService; remove(): void }) {
  const [store] = useState(createReceiver);
  const { phase, error } = store();
  const replay = useReplay(true, id, name, store);
  const recovering = phase === 'Recovering RTL-SDR';
  const busy = phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping' || recovering;
  return <section aria-labelledby={id}>
    <Head title={name} id={id}>{phase} <button className="btn small" type="button" disabled={busy} onClick={remove}>Remove receiver</button></Head>
    <Readout label="Receiver identity" items={[[ 'Receiver ID', id ]]} />
    {error && <p className="alert" role="alert">{error}</p>}
    <SourcePanel receiver={id} busy={busy} stopping={phase === 'Stopping'} running={phase === 'Decoding'} recovering={recovering}
      live={replay.live} onStart={replay.start} onStop={replay.stop} decode={replay.decode} />
    <AudioPanel audio={replay.audio} error={replay.audioError} />
    <label className="check"><input type="checkbox" checked={replay.recording} disabled={!canStoreRecordings()}
      onChange={(event) => replay.setRecording(event.target.checked)} /> Record calls on {name}</label>
    {replay.captureError && <p className="alert" role="alert">{replay.captureError}</p>}
    <LockSection service={service} receiver={id} />
    <RadioNamesPanel receiver={id} store={store} />
  </section>;
}
