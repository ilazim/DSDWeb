// SPDX-License-Identifier: GPL-3.0-or-later
import { defaultReceiverId, maxReceivers, type HostService } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { AudioPanel } from './audio-panel';
import { useHostHealth } from './host-health';
import { LockSection } from './lock-section';
import { createReceiver } from './receiver-store';
import { receiverAudio } from './remote-host';
import { useReplay } from './replay';
import { SourcePanel } from './source-panel';
import { Head, Readout } from './ui';

const bandwidth = { full: 'Full', low: 'Low', audio: 'Audio only' };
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
        ['Last decode', last === undefined ? '—' : new Date(last).toLocaleTimeString()],
        ['Audio ring', audio ? `${Math.round(audio.ringFill * 100)} %` : '—'],
        ['Dropped frames', audio ? audio.droppedFrames.toLocaleString() : '—'],
      ]} />;
    })}
    <Head title="Connected clients" />
    {clients.length ? <table className="grid" aria-label="Connected clients">
      <thead><tr><th>Client</th><th>Link / RTT</th><th>Audio</th><th /></tr></thead>
      <tbody>{clients.map((client) => {
        const report = client.report && now - client.report.at < 10_000 ? client.report : undefined;
        const peer = client.peer;
        const receiver = receivers.find(({ id }) => id === client.receiver);
        return <tr key={`${client.clientKey}:${client.since}`}>
          <td className="wrap">{client.name}<br /><span className="muted">{client.role.name} · {bandwidth[client.mode]}{receivers.length > 1 && ` · ${receiver?.name}`}</span></td>
          <td>{candidate[peer?.connection ?? 'unknown']}<br /><span className="muted">{peer?.rttMs === undefined ? '—' : `${peer.rttMs} ms`}</span></td>
          <td className="wrap">{peer?.audioKbps === undefined ? '—' : `${peer.audioKbps} kb/s`}<br />
            <span className="muted">{report ? `${report.delayMs} ms · ${report.concealedPct.toFixed(1)} % concealed` : `${client.delaySeconds} s listener delay · — concealed`}</span></td>
          <td><button type="button" className="btn small" aria-label={`Disconnect ${client.name}`} onClick={() => service.disconnect(client.clientKey)}>Disconnect</button></td>
        </tr>;
      })}</tbody>
    </table> : <p className="empty-row">Nobody is connected.</p>}
  </section>;
}

export function ExtraReceivers({ service }: { service: HostService }) {
  const [slots, setSlots] = useState<number[]>([]);
  const available = Array.from({ length: maxReceivers - 1 }, (_, index) => index + 2).find((slot) => !slots.includes(slot));
  return <section aria-labelledby="receivers-title">
    <Head title="Receivers" id="receivers-title">{slots.length + 1}</Head>
    <p className="note">Set up the main receiver in Monitor. Add a receiver here to run another source alongside it.</p>
    <LockSection service={service} receiver={defaultReceiverId} />
    {slots.map((slot) => <ExtraReceiver key={slot} slot={slot} service={service} remove={() => setSlots((all) => all.filter((id) => id !== slot))} />)}
    <div className="btns single"><button className="btn small" type="button" disabled={available === undefined}
      onClick={() => { if (available !== undefined) setSlots((all) => [...all, available]); }}>Add receiver</button></div>
  </section>;
}

function ExtraReceiver({ slot, service, remove }: { slot: number; service: HostService; remove(): void }) {
  const id = `receiver-${slot}`;
  const name = `Receiver ${slot}`;
  const [store] = useState(createReceiver);
  const { phase, error } = store();
  const replay = useReplay(true, id, name, store);
  const busy = phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping';
  return <section aria-labelledby={id}>
    <Head title={name} id={id}>{phase} <button className="btn small" type="button" disabled={busy} onClick={remove}>Remove receiver</button></Head>
    <Readout items={[[ 'Receiver ID', id ]]} />
    {error && <p className="alert" role="alert">{error}</p>}
    <SourcePanel receiver={id} busy={busy} stopping={phase === 'Stopping'} running={phase === 'Decoding'}
      live={replay.live} onStart={replay.start} onStop={replay.stop} />
    <AudioPanel audio={replay.audio} error={replay.audioError} />
    <LockSection service={service} receiver={id} />
  </section>;
}
