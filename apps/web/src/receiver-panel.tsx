// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand, CallSlot, SystemIdentity } from '@dsdweb/shared';
import { defaultReceiverId } from '@dsdweb/remote';
import { useState } from 'react';
import { usePolicy } from './follow-policy';
import { loadSelectedProfile } from './keys-store';
import { useRadioNames } from './radio-names';
import { useReceiver } from './receiver-store';
import { syncLabel } from './sync-label';
import { Head } from './ui';

function CallRow({ call, decoding, command }: { call: CallSlot; decoding: boolean; command?: ApiCommand }) {
  const active = decoding && call.state === 2;
  const muteEncrypted = usePolicy((policy) => policy.muteEncrypted);
  const muted = muteEncrypted && !loadSelectedProfile();
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const slot = call.slot;
  const controls = command && active && call.kind === 2 && call.tg_id > 0 && call.tg_id <= 0xffffff && (slot === 0 || slot === 1);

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
  const target = call.tg_id ? `${call.kind === 3 ? 'ID' : 'TG'} ${call.tg_id}` : call.tg_text || '—';
  const name = useRadioNames((state) => call.radio_scope && state.receivers.get(defaultReceiverId)?.get(call.radio_scope)?.lookup(call.src_id));
  return (
    <tr data-live={active} aria-label={`Slot ${call.slot + 1} call`}>
      <td className={active ? 'ok' : 'muted'}>{String(call.slot + 1).padStart(2, '0')}</td>
      <td>{call.protocol_label || '—'}</td>
      <td>{target}</td>
      <td>{call.src_id || call.src_text || '—'}</td>
      <td className="wrap">{name || call.src_label || '—'}</td>
      <td><span className="flex flex-wrap gap-x-2">
        <span className={call.enc ? 'warn' : 'muted'}>{call.enc === undefined ? 'Encryption unknown' : call.enc ? 'Encrypted' : 'Clear voice'}</span>
        {call.enc && active && <span className="tag" data-warn="true">{muted ? 'Muted (no key)' : 'ENC'}</span>}
        {call.emergency && <span className="warn">Emergency</span>}
      </span></td>
      <td className={active ? 'ok' : 'muted'}>
        <span>{active ? 'Receiving' : 'Last heard'}</span>
        {controls && <span className="row-actions">
          {(['Hold', 'Skip', 'Lock out'] as const).map((action) => <button key={action} className="btn small" type="button"
            data-call-action={action} disabled={pending} onClick={() => void act(action)}>{action}</button>)}
        </span>}
        {message && <span className="block muted" aria-live="polite">{message}</span>}
      </td>
    </tr>
  );
}

export function ReceiverPanel({ command }: { command?: ApiCommand }) {
  const calls = useReceiver((state) => state.calls);
  const decoding = useReceiver((state) => state.phase === 'Decoding');
  const status = useReceiver((state) => state.status);
  const trunking = status?.available && status.trunking;
  const live = calls.filter((call) => decoding && call.state === 2).length;
  return (
    <section aria-labelledby="receiver-title">
      <Head title="Calls" id="receiver-title">{calls.length ? `${live} / ${calls.length}` : ''}</Head>
      {calls.length ? <table className="grid">
        <thead><tr><th>Slot</th><th>Proto</th><th>Target</th><th>Source</th><th>Alias</th><th>Voice</th><th>State</th></tr></thead>
        <tbody>{calls.map((call) => <CallRow key={call.callId ?? `${call.slot}:${call.tg_id}`} call={call} decoding={decoding}
          command={trunking ? command : undefined} />)}</tbody>
      </table> : <p className="empty-row">{decoding ? 'Listening for digital voice…' : 'No calls decoded yet.'}</p>}
    </section>
  );
}

const systemTypes: Record<string, string> = {
  p25_trunked: 'P25 trunked', dmr_tier3: 'DMR Tier III', dmr_capacity_plus: 'DMR Capacity Plus',
  dmr_connect_plus: 'DMR Connect Plus', dmr_xpt: 'DMR XPT', nxdn_trunked: 'NXDN trunked',
};
const t3Models = ['Tiny', 'Small', 'Large', 'Huge'];
const dmrMakers: Record<string, string> = { dmr_connect_plus: 'Motorola', dmr_capacity_plus: 'Motorola', dmr_xpt: 'Hytera' };
export const systemTypeLabel = (identity?: SystemIdentity | null) => {
  const type = identity?.system_type;
  if (!type) return undefined;
  if (type === 'dmr_tier3') {
    if (identity.capacity_max) return 'DMR Tier III · Capacity Max';
    const model = identity.dmr_t3_model != null ? t3Models[identity.dmr_t3_model] : undefined;
    return model ? `DMR Tier III · ${model}` : 'DMR Tier III';
  }
  const maker = dmrMakers[type];
  if (!maker) return systemTypes[type] ?? type;
  const brand = identity.dmr_brand?.trim();
  return `${brand ? `DMR ${brand}` : systemTypes[type]} (${maker})`;
};
export const vendorLabel = (fid?: number | null) => {
  if (fid == null) return undefined;
  if (fid === 0x10 || fid === 0x06) return 'Motorola';
  if (fid === 0x68) return 'Hytera';
  if (fid === 0x58) return 'Tait';
  return `FID 0x${fid.toString(16).toUpperCase().padStart(2, '0')}`;
};

/** The large frequency readout and system identity band across the top of the monitor. */
export function SystemPanel({ tunedHz }: { tunedHz?: number }) {
  const system = useReceiver((state) => state.system);
  const status = useReceiver((state) => state.status);
  const phase = useReceiver((state) => state.phase);
  const lastSync = useReceiver((state) => state.lastSync);
  const nac = useReceiver((state) => state.nac);
  const callProtocol = useReceiver((state) => state.calls.find((call) => call.protocol_label)?.protocol_label);
  const protocol = system?.protocol || callProtocol || (status?.available && status.protocol) || '—';
  const current = system?.p25_neighbors?.find((neighbor) => neighbor.current_cc);
  const lastSite = useReceiver((state) => state.events.find((row) => row.site_text)?.site_text);
  const frequency = system?.vc_freq_hz || system?.center_freq_hz || system?.cc_freq_hz || tunedHz;
  const ended = phase === 'Replay complete' || phase === 'Stopped' || phase === 'Failed';
  const sync = ended ? lastSync : status?.synctype ?? system?.synctype;
  // The decoder's PCM/RF level advisories describe input gain. This console runs file replays.
  const notice = status?.message?.text;
  const showNotice = !ended && notice && !/^(?:Input|RF) Level CLIP\b/i.test(notice);
  const role = system?.vc_freq_hz ? 'Voice channel' : system?.cc_freq_hz ? 'Control channel' : '';
  const [whole, fraction] = frequency ? (frequency / 1e6).toFixed(6).split('.') : [];
  const identity = system?.identity;
  const hex = (value: number, width = 1) => `0x${value.toString(16).toUpperCase().padStart(width, '0')}`;
  const p25 = protocol.startsWith('P25');
  const nacValue = identity?.nac ?? (p25 ? nac : undefined);
  const wacn = identity?.wacn ?? current?.wacn;
  const sysid = identity?.sysid ?? current?.sysid;
  const rfss = identity?.rfss ?? current?.rfss;
  const site = identity?.site ?? current?.site;
  const dmr = identity?.family === 1;
  const nxdn = identity?.family === 3;
  const part = (key: string, value: string | undefined): [string, string][] => (value ? [[key, value]] : []);
  const typeLabel = systemTypeLabel(identity);
  const syncFull = syncLabel(sync);
  const impliesProtocol = protocol !== '—' && !!typeLabel?.startsWith(protocol.slice(0, 3));
  const ids: [string, string][] = [
    ...(impliesProtocol ? [] : [['Protocol', protocol] as [string, string]]),
    ...part('Type', typeLabel),
    ...(dmr ? part('Vendor', vendorLabel(identity.dmr_vendor)) : []),
    ...part('NAC', nacValue != null ? hex(nacValue, 3) : undefined),
    ...part('WACN', wacn != null ? wacn.toString(16).toUpperCase() : undefined),
    ...(dmr ? [
      ...part('CC', identity.color_code != null ? String(identity.color_code) : undefined),
      ...part('Net', identity.dmr_net != null ? String(identity.dmr_net) : undefined),
      ...part('Site', identity.dmr_site != null ? String(identity.dmr_site) : identity.dmr_net != null ? undefined : identity.site_text || undefined),
      ...part('SYS', identity.dmr_t3_syscode != null ? hex(identity.dmr_t3_syscode) : undefined),
    ] : nxdn ? [
      ...part('RAN', identity.ran != null ? String(identity.ran) : undefined),
      ...part('System', identity.nxdn_sys != null ? String(identity.nxdn_sys) : undefined),
      ...part('Site', identity.nxdn_site != null ? String(identity.nxdn_site) : undefined),
    ] : [
      ['System ID', sysid != null ? hex(sysid) : '—'],
      ['RFSS', rfss != null ? String(rfss) : '—'],
      ['Site', site != null ? String(site) : '—'],
    ] as [string, string][]),
    ['Sync', syncFull.split(' ')[0]],
  ];
  return (
    <section className="readout-band" aria-labelledby="system-title">
      <div className="readout-main">
        <h2 id="system-title" className="sr-only">System &amp; site</h2>
        <div className="freq" aria-label="Frequency">{frequency ? <>{whole}.{fraction.slice(0, 3)}<small>{fraction.slice(3)}</small></> : '———.———'}</div>
        <div className="freq-sub flex flex-wrap gap-x-2">
          <span>{frequency ? `${(frequency / 1e6).toFixed(5)} MHz` : 'MHz'}</span>
          {role && <span>{role}</span>}
          {ended && (lastSync !== undefined || protocol !== '—') && <span className="dim">Last known · Ended</span>}
        </div>
        {identity?.site_text && <div className="freq-sub site-line" title={identity.site_text}>{identity.site_text}</div>}
        {showNotice && <p className="note">{notice}</p>}
        {!current && lastSite && <p className="note">Last event: {lastSite}</p>}
      </div>
      <dl className="ids">
        {ids.map(([key, value]) => <div key={key}><dt>{key}</dt><dd title={key === 'Sync' ? syncFull : undefined} className={key === 'Sync' && sync !== undefined && sync >= 0 && !ended ? 'ok' : undefined}>{value}</dd></div>)}
      </dl>
    </section>
  );
}
