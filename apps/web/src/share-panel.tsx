// SPDX-License-Identifier: GPL-3.0-or-later
import { builtinRoles, createInvite, createReceiverInvite, keyFingerprint, lanPairingEndpoint, serveLanMailbox, type AuditFilter, type AuditRecord, type InviteRecord, type MemberBan, type MemberRecord } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { AuditSection } from './audit-section';
import { InternetShare } from './internet-share';
import { initialInviteFields, InviteFields } from './invite-fields';
import { QrCode } from './qr-code';
import { ExtraReceivers, HostDashboard } from './host-dashboard';
import { RolesEditor, roleOptions, type RoleEntry } from './roles-editor';
import { useHostService } from './remote-host';
import { internetAvailable, inviteLink } from './remote-internet';
import { Head, Outcome, Readout, Row, useRunner } from './ui';

const roleLabel = (id: string, custom: RoleEntry[] = []) =>
  (builtinRoles as Record<string, { name: string }>)[id]?.name ?? custom.find((entry) => entry.id === id)?.role.name ?? id;
const when = (time?: number) => time ? new Date(time).toLocaleString() : 'never';
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;
const testReceiverInvites = import.meta.env.VITE_DSDWEB_UNIFIED_INVITES === 'on';

function RoleSelect({ label, value, onChange, custom, disabled }: { label: string; value: string; onChange(role: string): void; custom: RoleEntry[]; disabled?: boolean }) {
  return <select aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
    {roleOptions(custom).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
  </select>;
}

export function SharePanel() {
  const { service, error: loadError, revision } = useHostService();
  const [fingerprint, setFingerprint] = useState('');
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [bans, setBans] = useState<MemberBan[]>([]);
  const [audit, setAudit] = useState<AuditRecord[]>([]);
  const [role, setRole] = useState('listener');
  const [custom, setCustom] = useState<RoleEntry[]>([]);
  const [openInvites, setOpenInvites] = useState<InviteRecord[]>([]);
  const [fields, setFields] = useState(initialInviteFields);
  const [uses, setUses] = useState(1);
  const [typeFilter, setTypeFilter] = useState('');
  const [memberFilter, setMemberFilter] = useState('');
  const [label, setLabel] = useState('');
  const [invite, setInvite] = useState<{ id: string; key: string; link: string }>();
  const [receiverInvite, setReceiverInvite] = useState(false);
  const [bridgeAddress, setBridgeAddress] = useState(() => {
    try { return localStorage.getItem('dsdweb.lan.endpoint') ?? ''; } catch { return ''; }
  });
  const [bridgeToken, setBridgeToken] = useState('');
  const [bridge, setBridge] = useState<{ endpoint: string; token: string }>();
  const [verifiedBridge, setVerifiedBridge] = useState<typeof bridge>();
  const bridgeReady = Boolean(bridge && verifiedBridge === bridge);
  const [bridgeError, setBridgeError] = useState('');
  const [mode, setMode] = useState<'lan' | 'internet'>(internetAvailable ? 'internet' : 'lan');
  const [internetOpened, setInternetOpened] = useState(internetAvailable);
  const invites = useRunner();
  const pairing = useRunner();
  const actions = useRunner();

  useEffect(() => { if (service) void keyFingerprint(service.hostKey).then(setFingerprint); }, [service]);
  const enabled = service?.enabled;
  useEffect(() => {
    if (!service || !enabled || !bridge) return;
    return serveLanMailbox(bridge.endpoint, bridge.token, (code) => service.answerLanInvite(code), (error) => {
      setVerifiedBridge(error ? undefined : bridge);
      setBridgeError(error ?? '');
    });
  }, [service, enabled, bridge]);
  useEffect(() => {
    if (!service) return;
    let current = true;
    const filter: AuditFilter = { ...(typeFilter ? { types: [typeFilter] } : {}), ...(memberFilter ? { clientKey: memberFilter } : {}) };
    void Promise.all([service.members.list(), service.audit.query(filter, 200), service.roles.list(), service.invites.list(), service.members.bans()]).then(([list, log, roles, open, blocked]) => {
      if (current) { setMembers(list); setAudit(log); setCustom(roles); setOpenInvites(open); setBans(blocked); }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [service, revision, typeFilter, memberFilter]);

  if (!service) return <div className="page"><p className="empty-row">{loadError || 'Opening the host store…'}</p></div>;
  const clients = service.clientDetails();
  const online = new Set(clients.map((client) => client.clientKey));

  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="share-title">
        <Head title="Sharing" id="share-title" />
        <Row label="Sharing"><span><input type="checkbox" aria-label="Share this receiver" checked={service.enabled}
          onChange={(event) => service.setEnabled(event.target.checked)} /> {service.enabled ? 'On' : 'Off'}</span></Row>
        <Readout label="Host key" items={[['Key', <span title={service.hostKey}>{fingerprint || '…'}</span>], ['Clients', String(clients.length)]]} />
        <p className="note">{mode === 'internet' ? 'Use one invite to connect a device, even on the same Wi-Fi. Neither device needs an account.'
          : 'Use the LAN pairing bridge to create a single invite that works without internet access. The recipient only needs the invite.'}</p>

        {internetAvailable && <div className="btns" role="group" aria-label="Sharing mode">
          <button type="button" className="btn" aria-pressed={mode === 'internet'} onClick={() => { setInternetOpened(true); setMode('internet'); }}>Invite link or key</button>
          <button type="button" className="btn" aria-pressed={mode === 'lan'} onClick={() => setMode('lan')}>LAN without internet</button>
        </div>}
        {internetOpened && <div hidden={mode !== 'internet'}><InternetShare service={service} revision={revision} /></div>}

        {mode === 'lan' && <>
        <Head title="LAN pairing bridge" />
        <form onSubmit={(event) => {
          event.preventDefault();
          void pairing.run(async () => {
            const endpoint = lanPairingEndpoint(bridgeAddress);
            try { localStorage.setItem('dsdweb.lan.endpoint', endpoint); } catch { /* Storage may be disabled. */ }
            setVerifiedBridge(undefined); setBridgeError(''); setInvite(undefined);
            setBridge({ endpoint, token: bridgeToken.trim() });
            setBridgeToken('');
          }, '');
        }}>
          <Row label="Bridge address"><input type="url" aria-label="LAN bridge address" value={bridgeAddress} onChange={(event) => setBridgeAddress(event.target.value)} /></Row>
          <Row label="Host token"><input type="password" aria-label="LAN bridge host token" autoComplete="off" value={bridgeToken} onChange={(event) => setBridgeToken(event.target.value)} /></Row>
          <div className="btns single"><button className="btn" type="submit" disabled={!enabled || !bridgeAddress.trim() || !bridgeToken.trim()}>Connect LAN bridge</button></div>
        </form>
        <Outcome message={enabled && bridgeReady ? 'LAN bridge ready.' : ''} error={pairing.error || bridgeError} />
        {!enabled && <p className="note">Turn sharing on to connect the LAN bridge.</p>}
        <Head title="New LAN invite" />
        <form onSubmit={(event) => {
          event.preventDefault();
          void invites.run(async () => {
            if (!enabled || !bridge || !bridgeReady) throw new Error('Connect the LAN pairing bridge first.');
            if (!(await service.roles.resolve(role))) throw new Error('Unknown role.');
            const { hours, noExpiry, guest, guestMinutes, inviteName, hostComment } = fields;
            const options = { role, label, ttlMs: noExpiry ? null : hours * 3600_000, endpoint: bridge.endpoint };
            const { invite: made, text } = await (receiverInvite ? createReceiverInvite(service.identity, options) : createInvite(service.identity, options));
            await service.invites.add({ id: made.id, role: made.role, label: made.label, expires: made.expires, maxUses: uses,
              boundAccess: true, inviteName, hostComment, ...(guest ? { guestSeconds: guestMinutes * 60 } : {}),
              ...(receiverInvite && { routes: { lan: true } }) });
            setInvite({ id: made.id, key: text, link: receiverInvite ? inviteLink(text, undefined, `${bridge.endpoint}/`) : inviteLink(text) });
            setOpenInvites(await service.invites.list());
          }, 'Invite created.');
        }}>
          <Row label="Role"><RoleSelect label="Invite role" value={role} onChange={setRole} custom={custom} /></Row>
          <Row label="Uses"><input type="number" aria-label="Invite uses" min={1} max={100} value={uses} onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} /></Row>
          <Row label="Receiver name"><input type="text" aria-label="Receiver name" value={label} maxLength={64} placeholder="Shown to the invited device"
            onChange={(event) => setLabel(event.target.value)} /></Row>
          <InviteFields fields={fields} onChange={setFields} />
          {testReceiverInvites && <Row label="Test format"><label><input type="checkbox" checked={receiverInvite}
            onChange={(event) => { setReceiverInvite(event.target.checked); setInvite(undefined); }} /> Receiver invite (LAN only)</label></Row>}
          <div className="btns single"><button className="btn" type="submit" disabled={!enabled || !bridgeReady || invites.busy || !label.trim()}>Create invite</button></div>
        </form>
        <Outcome message={invites.message} error={invites.error} />
        {openInvites.length > 0 && <table className="grid" aria-label="Open invites">
          <thead><tr><th>Invite name</th><th>Receiver name</th><th>Role</th><th>Used</th><th>Expires</th><th /></tr></thead>
          <tbody>{openInvites.map((row) => <tr key={row.id}>
            <td className="wrap">{row.inviteName || '—'}{row.hostComment && <><br /><span className="muted">{row.hostComment}</span></>}</td>
            <td className="wrap">{row.label}</td><td>{roleLabel(row.role, custom)}{row.guestSeconds ? ` · guest ${row.guestSeconds / 60} min` : ''}</td><td>{row.useCount ?? 0}/{row.maxUses ?? 1}</td>
            <td className="muted">{row.expires === null ? 'No expiry' : when(row.expires)}</td>
            <td><button type="button" className="btn small" aria-label={`Revoke invite ${row.inviteName || row.label}`}
              onClick={() => void actions.run(async () => {
                await service.revokeReceiverInvite(row.id);
                setInvite((shown) => shown?.id === row.id ? undefined : shown);
              }, 'Invite revoked.')}>Revoke</button></td>
          </tr>)}</tbody>
        </table>}
        {invite && <div className="invite">
          <textarea className="code" aria-label="Invite text" readOnly rows={4} value={invite.key} onFocus={(event) => event.currentTarget.select()} />
          <div className="btns">
            <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(invite.key)}>Copy invite key</button>
            <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(invite.link)}>Copy link</button>
          </div>
          <QrCode text={invite.link} label="Invite QR code" />
        </div>}
        </>}
      </section>

      <section aria-labelledby="members-title">
        <HostDashboard service={service} />
        <Head title="Members" id="members-title">{members.length}</Head>
        {members.length ? <table className="grid" aria-label="Members">
          <thead><tr><th>Name</th><th>Key</th><th>Role</th><th>Last seen</th><th /></tr></thead>
          <tbody>{members.map((member) => <tr key={member.clientKey}>
            <td className="wrap">{member.name}{online.has(member.clientKey) && <span className="ok"> ● online</span>}</td>
            <td className="muted" title={member.clientKey}>{short(member.clientKey)}</td>
            <td>{member.source === 'internet' ? roleLabel(member.role, custom)
              : <RoleSelect label={`Role of ${member.name}`} value={member.role} custom={custom} onChange={(next) => void actions.run(() => service.setRole(member.clientKey, next), 'Role changed.')} />}</td>
            <td className="muted">{online.has(member.clientKey) ? 'now' : when(member.lastSeen)}{member.expiresAt ? ` · access until ${new Date(member.expiresAt).toLocaleString()}` : ''}</td>
            <td><div className="btns">
              {member.source !== 'internet' &&
              <button type="button" className="btn small" aria-label={`Remove ${member.name}`}
                onClick={() => void actions.run(() => service.remove(member.clientKey), `Removed ${member.name}.`)}>Remove</button>}
              <button type="button" className="btn small" aria-label={`Ban ${member.name}`} disabled={actions.busy}
                onClick={() => void actions.run(() => service.ban(member.clientKey), `Banned ${member.name}.`)}>Ban</button>
            </div></td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">No members yet.</p>}

        <Head title="Banned members">{bans.length}</Head>
        {bans.length > 0 && <table className="grid" aria-label="Banned members">
          <thead><tr><th>Name</th><th>Scope</th><th>Since</th><th /></tr></thead>
          <tbody>{bans.map((ban) => <tr key={ban.id}>
            <td>{ban.name}</td><td>{ban.userId?.startsWith('invite:') ? 'Invite device' : ban.userId ? 'Internet account' : 'LAN device'}</td><td>{when(ban.at)}</td>
            <td><button type="button" className="btn small" aria-label={`Unban ${ban.name}`} disabled={actions.busy}
              onClick={() => void actions.run(() => service.unban(ban.id), `Unbanned ${ban.name}.`)}>Unban</button></td>
          </tr>)}</tbody>
        </table>}

        <Outcome message={actions.message} error={actions.error} />

        <ExtraReceivers service={service} />
        {mode === 'lan' && <RolesEditor roles={custom} receivers={service.receivers()} onSave={(id, value) => service.saveRole(id, value)} onDelete={(id) => service.deleteRole(id)} />}
        <AuditSection service={service} audit={audit} members={members} typeFilter={typeFilter} memberFilter={memberFilter}
          onType={setTypeFilter} onMember={setMemberFilter} />
      </section>
    </div>
  </div>;
}
