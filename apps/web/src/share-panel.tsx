// SPDX-License-Identifier: GPL-3.0-or-later
import { builtinRoles, createInvite, inviteRoleIds, keyFingerprint, type AuditRecord, type BuiltinRoleId, type MemberRecord, type PairReview } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { InternetShare } from './internet-share';
import { QrCode } from './qr-code';
import { useHostService } from './remote-host';
import { internetAvailable } from './remote-internet';
import { Head, Outcome, Readout, Row, useRunner } from './ui';

const roleLabel = (id: string) => builtinRoles[id as BuiltinRoleId]?.name ?? id;
const when = (time?: number) => time ? new Date(time).toLocaleString() : 'never';
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;

function RoleSelect({ label, value, onChange, disabled }: { label: string; value: BuiltinRoleId; onChange(role: BuiltinRoleId): void; disabled?: boolean }) {
  return <select aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as BuiltinRoleId)}>
    {inviteRoleIds.map((id) => <option key={id} value={id}>{roleLabel(id)}</option>)}
  </select>;
}

export function SharePanel() {
  const { service, error: loadError, revision } = useHostService();
  const [fingerprint, setFingerprint] = useState('');
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [audit, setAudit] = useState<AuditRecord[]>([]);
  const [role, setRole] = useState<BuiltinRoleId>('listener');
  const [label, setLabel] = useState('');
  const [invite, setInvite] = useState('');
  const [offerCode, setOfferCode] = useState('');
  const [review, setReview] = useState<PairReview>();
  const [approveRole, setApproveRole] = useState<BuiltinRoleId>('listener');
  const [answer, setAnswer] = useState('');
  const [mode, setMode] = useState<'lan' | 'internet'>('lan');
  const invites = useRunner();
  const pairing = useRunner();
  const actions = useRunner();

  useEffect(() => { if (service) void keyFingerprint(service.hostKey).then(setFingerprint); }, [service]);
  useEffect(() => {
    if (!service) return;
    let current = true;
    void Promise.all([service.members.list(), service.audit.recent(200)]).then(([list, log]) => {
      if (current) { setMembers(list); setAudit(log); }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [service, revision]);

  if (!service) return <div className="page"><p className="empty-row">{loadError || 'Opening the host store…'}</p></div>;
  const clients = service.clients();
  const online = new Set(clients.map((client) => client.clientKey));

  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="share-title">
        <Head title="Sharing" id="share-title" />
        <Row label="Sharing"><span><input type="checkbox" aria-label="Share this receiver" checked={service.enabled}
          onChange={(event) => service.setEnabled(event.target.checked)} /> {service.enabled ? 'On' : 'Off'}</span></Row>
        <Readout label="Host key" items={[['Key', <span title={service.hostKey}>{fingerprint || '…'}</span>], ['Clients', String(clients.length)]]} />
        <p className="note">Pairing works with no network service: codes are copied or shown as QR codes. The receiver's key fingerprint is
          pinned from the invite, so check that it matches.</p>

        {internetAvailable && <div className="btns" role="group" aria-label="Sharing mode">
          <button type="button" className="btn" aria-pressed={mode === 'lan'} onClick={() => setMode('lan')}>LAN</button>
          <button type="button" className="btn" aria-pressed={mode === 'internet'} onClick={() => setMode('internet')}>Internet</button>
        </div>}
        {internetAvailable && mode === 'internet' && <InternetShare service={service} revision={revision} />}

        {mode === 'lan' && <>
        <Head title="New invite" />
        <form onSubmit={(event) => {
          event.preventDefault();
          void invites.run(async () => {
            const { invite: made, text } = await createInvite(service.identity, { role, label });
            await service.invites.add({ id: made.id, role: made.role, label: made.label, expires: made.expires });
            setInvite(text);
          }, 'Invite created. It works once and expires in 24 hours.');
        }}>
          <Row label="Role"><RoleSelect label="Invite role" value={role} onChange={setRole} /></Row>
          <Row label="Name"><input type="text" aria-label="Receiver name" value={label} maxLength={64} placeholder="Shown to the invited device"
            onChange={(event) => setLabel(event.target.value)} /></Row>
          <div className="btns single"><button className="btn" type="submit" disabled={invites.busy || !label.trim()}>Create invite</button></div>
        </form>
        <Outcome message={invites.message} error={invites.error} />
        {invite && <div className="invite">
          <textarea className="code" aria-label="Invite text" readOnly rows={4} value={invite} onFocus={(event) => event.currentTarget.select()} />
          <div className="btns single"><button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(invite)}>Copy invite</button></div>
          <QrCode text={invite} label="Invite QR code" />
        </div>}

        <Head title="Add a device" />
        {!review ? <form onSubmit={(event) => {
          event.preventDefault();
          void pairing.run(async () => {
            const next = await service.review(offerCode);
            setReview(next);
            setApproveRole(next.suggestedRole);
            setAnswer('');
          }, 'Check the device below.');
        }}>
          <textarea className="code" aria-label="Offer code" rows={4} value={offerCode} placeholder="Paste the offer code from the device"
            spellCheck={false} onChange={(event) => setOfferCode(event.target.value)} />
          <div className="btns single"><button className="btn" type="submit" disabled={pairing.busy || !offerCode.trim() || !service.enabled}>Review offer</button></div>
          {!service.enabled && <p className="note">Turn sharing on first.</p>}
        </form> : <div aria-label="Pairing review">
          <Readout label="Device" items={[
            ['Name', review.name], ['Key', short(review.clientKey)], ['Safety number', review.safetyNumber],
            ['Status', review.known ? 'Known device' : 'New device (valid invite)'],
          ]} />
          <p className="note">Compare the safety number with the one the device shows before you approve.</p>
          {!answer && <>
            <Row label="Role"><RoleSelect label="Approve as" value={approveRole} onChange={setApproveRole} /></Row>
            <div className="btns">
              <button type="button" className="btn go" disabled={pairing.busy} onClick={() => void pairing.run(async () => {
                setAnswer(await service.approve(review, approveRole));
              }, 'Approved. Give the answer code to the device.')}>Approve</button>
              <button type="button" className="btn" disabled={pairing.busy} onClick={() => { service.decline(review); setReview(undefined); setOfferCode(''); }}>Decline</button>
            </div>
          </>}
          {answer && <div className="invite">
            <textarea className="code" aria-label="Answer code" readOnly rows={4} value={answer} onFocus={(event) => event.currentTarget.select()} />
            <div className="btns single"><button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(answer)}>Copy answer</button></div>
            <QrCode text={answer} label="Answer QR code" />
            <div className="btns single"><button type="button" className="btn" onClick={() => { setReview(undefined); setAnswer(''); setOfferCode(''); }}>Done</button></div>
          </div>}
        </div>}
        <Outcome message={pairing.message} error={pairing.error} />
        </>}
      </section>

      <section aria-labelledby="members-title">
        <Head title="Members" id="members-title">{members.length}</Head>
        {members.length ? <table className="grid" aria-label="Members">
          <thead><tr><th>Name</th><th>Key</th><th>Role</th><th>Last seen</th><th /></tr></thead>
          <tbody>{members.map((member) => <tr key={member.clientKey}>
            <td className="wrap">{member.name}{online.has(member.clientKey) && <span className="ok"> ● online</span>}</td>
            <td className="muted" title={member.clientKey}>{short(member.clientKey)}</td>
            <td><RoleSelect label={`Role of ${member.name}`} value={member.role} onChange={(next) => void actions.run(() => service.setRole(member.clientKey, next), 'Role changed.')} /></td>
            <td className="muted">{online.has(member.clientKey) ? 'now' : when(member.lastSeen)}</td>
            <td><button type="button" className="btn small" aria-label={`Remove ${member.name}`}
              onClick={() => void actions.run(() => service.remove(member.clientKey), `Removed ${member.name}.`)}>Remove</button></td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">No members yet.</p>}

        <Head title="Connected" id="clients-title">{clients.length}</Head>
        {clients.length ? <table className="grid" aria-label="Connected clients">
          <thead><tr><th>Name</th><th>Role</th><th>Since</th><th /></tr></thead>
          <tbody>{clients.map((client) => <tr key={client.clientKey}>
            <td className="wrap">{client.name || short(client.clientKey)}</td><td>{client.role.name}</td>
            <td className="muted">{when(client.since)}</td>
            <td><button type="button" className="btn small" aria-label={`Disconnect ${client.name || short(client.clientKey)}`}
              onClick={() => service.disconnect(client.clientKey)}>Disconnect</button></td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">Nobody is connected.</p>}
        <Outcome message={actions.message} error={actions.error} />

        <Head title="Audit log" id="audit-title">
          <button type="button" className="btn small" disabled={!audit.length} onClick={() => void service.audit.exportJson().then((json) => {
            const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
            const link = document.createElement('a');
            link.href = url; link.download = 'dsdweb-audit.json'; link.click();
            URL.revokeObjectURL(url);
          })}>Export</button>
        </Head>
        {audit.length ? <table className="grid" aria-label="Audit log">
          <thead><tr><th>Time</th><th>Event</th><th>Device</th><th>Detail</th></tr></thead>
          <tbody>{audit.map((row) => <tr key={row.id}>
            <td className="muted">{new Date(row.at).toLocaleTimeString()}</td>
            <td className={row.type === 'denied' || row.type === 'rejected' || row.type === 'pair_rejected' ? 'warn' : undefined}>{row.type.replaceAll('_', ' ')}</td>
            <td className="wrap">{row.name || (row.clientKey ? short(row.clientKey) : '—')}</td>
            <td className="wrap muted">{[row.command, row.reason, row.detail].filter(Boolean).join(' · ') || '—'}</td>
          </tr>)}</tbody>
        </table> : <p className="empty-row">No entries yet.</p>}
      </section>
    </div>
  </div>;
}
