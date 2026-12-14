// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand, CallSlot } from '@dsdweb/shared';
import { useState } from 'react';
import { useReceiver } from './receiver-store';
import { syncLabel } from './sync-label';

function CallCard({ call, decoding, command }: { call: CallSlot; decoding: boolean; command?: ApiCommand }) {
  const active = decoding && call.state === 2;
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const slot = call.slot;

  async function act(action: 'Hold' | 'Skip' | 'Lock out') {
    if (!command || (slot !== 0 && slot !== 1)) return;
    setPending(true);
    try {
      const reply = action === 'Hold' ? await command('tg_hold_set', { value: call.tg_id })
        : await command(action === 'Skip' ? 'skip_slot' : 'lockout_slot', { value: slot });
      setMessage(reply.ok ? `${action} queued.` : reply.error.message);
    } catch (error) { setMessage(String(error)); }
    finally { setPending(false); }
  }
  return (
    <article className="call-card" aria-label={`Slot ${call.slot + 1} call`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="micro">SLOT {String(call.slot + 1).padStart(2, '0')} <span className="muted">/</span> {call.protocol_label || 'VOICE'}</span>
        <span className="pill" data-live={active}>{active ? 'Receiving' : 'Last heard'}</span>
      </div>
      {command && active && call.kind === 2 && call.tg_id > 0 && call.tg_id <= 0xffffff && (slot === 0 || slot === 1) && <>
        <div className="mt-3 flex flex-wrap gap-2">
          {(['Hold', 'Skip', 'Lock out'] as const).map((action) => <button key={action} className="button" type="button"
            data-call-action={action} disabled={pending} onClick={() => void act(action)}>{action}</button>)}
        </div>
        {message && <p className="muted mt-2 text-xs" aria-live="polite">{message}</p>}
      </>}
      <dl className="my-4 grid grid-cols-2 gap-3">
        <div><dt>{call.kind === 3 ? 'Target radio' : 'Talkgroup'}</dt><dd className="identity">{call.tg_id ? `${call.kind === 3 ? 'ID' : 'TG'} ${call.tg_id}` : call.tg_text || '—'}</dd></div>
        <div><dt>Source</dt><dd className="identity">{call.src_id || call.src_text || '—'}</dd></div>
        <div className="col-span-2"><dt>Talker alias</dt><dd className="wrap-anywhere">{call.src_label || '—'}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <span className="pill" data-warning={call.enc}>{call.enc === undefined ? 'Encryption unknown' : call.enc ? 'Encrypted' : 'Clear voice'}</span>
        {call.emergency && <span className="pill" data-warning="true">Emergency</span>}
      </div>
    </article>
  );
}

export function ReceiverPanel({ command }: { command?: ApiCommand }) {
  const calls = useReceiver((state) => state.calls);
  const decoding = useReceiver((state) => state.phase === 'Decoding');
  const status = useReceiver((state) => state.status);
  const trunking = status?.available && status.trunking;
  return (
    <section className="panel" aria-labelledby="receiver-title">
      <div className="section-index">02 / VOICE</div>
      <h2 id="receiver-title">Receiver</h2>
      <p className="muted mt-1 text-sm">Current and last-heard calls by slot.</p>
      <div className="mt-5 grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
        {calls.length ? calls.map((call) => <CallCard key={`${call.slot}:${call.tg_id}`} call={call} decoding={decoding}
          command={trunking ? command : undefined} />) : (
          <p className="empty">{decoding ? 'Listening for digital voice…' : 'No calls decoded yet.'}</p>
        )}
      </div>
    </section>
  );
}

export function SystemPanel() {
  const system = useReceiver((state) => state.system);
  const status = useReceiver((state) => state.status);
  const phase = useReceiver((state) => state.phase);
  const lastSync = useReceiver((state) => state.lastSync);
  const nac = useReceiver((state) => state.nac);
  const callProtocol = useReceiver((state) => state.calls.find((call) => call.protocol_label)?.protocol_label);
  const protocol = system?.protocol || callProtocol || (status?.available && status.protocol) || '—';
  const current = system?.p25_neighbors?.find((neighbor) => neighbor.current_cc);
  const lastSite = useReceiver((state) => state.events.find((row) => row.site_text)?.site_text);
  const frequency = system?.vc_freq_hz || system?.center_freq_hz || system?.cc_freq_hz;
  const ended = phase === 'Replay complete' || phase === 'Stopped' || phase === 'Failed';
  const sync = ended ? lastSync : status?.synctype ?? system?.synctype;
  // The decoder's PCM/RF level advisories describe input gain. This console runs file replays.
  const notice = status?.message?.text;
  const showNotice = !ended && notice && !/^(?:Input|RF) Level CLIP\b/i.test(notice);
  return (
    <section className="panel" aria-labelledby="system-title">
      <div className="section-index">03 / SIGNAL</div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="system-title">System &amp; site</h2>
        {ended && (lastSync !== undefined || protocol !== '—') && <span className="pill">Last known · Ended</span>}
      </div>
      <dl className="readout mt-4">
        <div><dt>Protocol</dt><dd>{protocol}</dd></div>
        {protocol.startsWith('P25') && nac !== undefined && <div><dt>NAC</dt><dd>0x{nac.toString(16).toUpperCase().padStart(3, '0')}</dd></div>}
        <div><dt>Site</dt><dd>{current ? `RFSS ${current.rfss} · Site ${current.site}` : '—'}</dd></div>
        <div><dt>System ID</dt><dd>{current ? `0x${current.sysid.toString(16).toUpperCase()}` : '—'}</dd></div>
        {current?.wacn != null && <div><dt>WACN</dt><dd>{current.wacn.toString(16).toUpperCase()}</dd></div>}
        <div><dt>Frequency</dt><dd>{frequency ? `${(frequency / 1e6).toFixed(5)} MHz` : '—'}</dd></div>
        <div><dt>Sync</dt><dd>{syncLabel(sync)}</dd></div>
      </dl>
      {!current && lastSite && <p className="muted mt-3 text-xs wrap-anywhere">Last event: {lastSite}</p>}
      {showNotice && <p className="muted mt-3 text-sm wrap-anywhere">{notice}</p>}
    </section>
  );
}
