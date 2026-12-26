// SPDX-License-Identifier: GPL-3.0-or-later
import { builtinRoles, createInvite, createReceiverInvite, inviteTokenHash, keyFingerprint, lanPairingEndpoint, RemoteError, serveLanMailbox,
  type AuditFilter, type AuditRecord, type HostService, type InviteRecord, type MemberBan, type MemberRecord, type RemoteInviteOptions } from '@dsdweb/remote';
import type { ReceiverHostMailbox } from '@dsdweb/sync';
import { useEffect, useState } from 'react';
import { AuditSection } from './audit-section';
import { InternetShare } from './internet-share';
import { initialInviteFields, InviteFields } from './invite-fields';
import { QrCode } from './qr-code';
import { ExtraReceivers, HostDashboard } from './host-dashboard';
import { RolesEditor, roleOptions, type RoleEntry } from './roles-editor';
import { useHostService } from './remote-host';
import { hostedMailbox, internetAvailable, inviteLink, localHost, publicInviteAppUrl, receiverMailbox, registerLocalReceiver, unifiedInviteIssuer } from './remote-internet';
import { serveReceiverMailbox } from './receiver-signaling';
import { Head, Outcome, Readout, Row, useRunner } from './ui';

const roleLabel = (id: string, custom: RoleEntry[] = []) =>
  (builtinRoles as Record<string, { name: string }>)[id]?.name ?? custom.find((entry) => entry.id === id)?.role.name ?? id;
const when = (time?: number) => time ? new Date(time).toLocaleString() : 'never';
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;
const publicApp = publicInviteAppUrl(import.meta.env.VITE_DSDWEB_PUBLIC_APP_URL);
type HostedRoute = { id: string; mailbox: ReceiverHostMailbox; app: string };

async function issueUnifiedInvite(service: HostService, options: Omit<RemoteInviteOptions, 'role'> & { role: string },
  endpoint: string | undefined, online: HostedRoute | undefined, stillAllowed?: () => Promise<boolean>) {
  if (!service.enabled || (!endpoint && !online)) throw new RemoteError('failed', 'Connect at least one sharing route first.');
  if (!(await service.roles.resolve(options.role))) throw new RemoteError('invalid_params', 'Unknown role.');
  const { role, label, hours, uses, guestMinutes, inviteName, hostComment } = options;
  const { invite, text: key } = await createReceiverInvite(service.identity, {
    role, label, ttlMs: hours === null ? null : hours * 3600_000, endpoint, mailbox: online?.id,
  });
  const digest = online ? await inviteTokenHash(invite.id) : undefined;
  const requireAuthority = async () => {
    if (!service.enabled || (stillAllowed && !await stillAllowed())) throw new RemoteError('denied', 'Owner access ended before the invite was issued.');
  };
  await requireAuthority();
  await service.invites.add({ id: invite.id, role, label: invite.label, expires: invite.expires, maxUses: uses,
    boundAccess: true, inviteName, hostComment, ...(guestMinutes !== undefined && { guestSeconds: guestMinutes * 60 }),
    routes: { ...(endpoint && { lan: true }), mailbox: online?.id, digest } });
  try {
    if (online && digest) {
      const published = await online.mailbox.publish(digest, invite.expires, AbortSignal.timeout(5000)).catch(() => false);
      if (!published) throw new RemoteError('failed', 'Could not publish the internet route. Try again when hosted signaling is ready.');
    }
    await requireAuthority();
    if (!await service.invites.get(invite.id)) {
      if (online && digest) await service.invites.queueMailboxRevoke(online.id, digest);
      throw new RemoteError('denied', 'The invite was revoked before it could be shared.');
    }
  } catch (error) {
    await service.revokeReceiverInvite(invite.id);
    throw error;
  }
  return { id: invite.id, key, link: inviteLink(key, undefined, online?.app ?? `${endpoint}/`) };
}

function RoleSelect({ label, value, onChange, custom, disabled }: { label: string; value: string; onChange(role: string): void; custom: RoleEntry[]; disabled?: boolean }) {
  return <select aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
    {roleOptions(custom).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
  </select>;
}

export function SharePanel() {
  const unifiedInvites = unifiedInviteIssuer();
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
  const [bridgeAddress, setBridgeAddress] = useState(() => {
    try { return localStorage.getItem('dsdweb.lan.endpoint') ?? ''; } catch { return ''; }
  });
  const [bridgeToken, setBridgeToken] = useState('');
  const [bridge, setBridge] = useState<{ endpoint: string; token: string }>();
  const [verifiedBridge, setVerifiedBridge] = useState<typeof bridge>();
  const bridgeReady = Boolean(bridge && verifiedBridge === bridge);
  const [bridgeError, setBridgeError] = useState('');
  const [mode, setMode] = useState<'lan' | 'internet'>(!unifiedInvites && internetAvailable ? 'internet' : 'lan');
  const [internetOpened, setInternetOpened] = useState(!unifiedInvites && internetAvailable);
  const [hosted, setHosted] = useState<{ id: string; mailbox: ReceiverHostMailbox }>();
  const [hostedReady, setHostedReady] = useState(false);
  const [hostedName, setHostedName] = useState('My receiver');
  const invites = useRunner();
  const pairing = useRunner();
  const actions = useRunner();
  const setup = useRunner();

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
    if (!service || !receiverMailbox) return;
    let current = true;
    void (async () => {
      if (!unifiedInvites) {
        const [binding, revokes] = await Promise.all([service.invites.hasHostedInvite(), service.invites.pendingMailboxRevokes()]);
        if (!current || (!binding && revokes.length === 0)) return;
      }
      const owner = await localHost(service.hostKey);
      const receiver = await owner?.receiver();
      if (!current || !receiver || receiver.host_key !== service.hostKey) return;
      if (!unifiedInvites) {
        const [binding, revokes] = await Promise.all([service.invites.hasHostedInvite(receiver.id), service.invites.pendingMailboxRevokes(receiver.id)]);
        if (!current || (!binding && revokes.length === 0)) return;
      }
      const mailbox = await hostedMailbox(service.hostKey, receiver.id);
      if (current && mailbox) setHosted({ id: receiver.id, mailbox });
    })().catch(() => { if (current) setup.setError('Could not look up the hosted receiver.'); });
    return () => { current = false; };
  }, [service, unifiedInvites]);
  useEffect(() => {
    setHostedReady(false);
    if (!service || !hosted) return;
    return serveReceiverMailbox(service, hosted.id, hosted.mailbox, setHostedReady, unifiedInvites);
  }, [service, enabled, hosted, unifiedInvites]);
  useEffect(() => {
    if (!service) return;
    let current = true;
    const filter: AuditFilter = { ...(typeFilter ? { types: [typeFilter] } : {}), ...(memberFilter ? { clientKey: memberFilter } : {}) };
    void Promise.all([service.members.list(), service.audit.query(filter, 200), service.roles.list(), service.invites.list(), service.members.bans()]).then(([list, log, roles, open, blocked]) => {
      if (current) { setMembers(list); setAudit(log); setCustom(roles); setOpenInvites(open); setBans(blocked); }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [service, revision, typeFilter, memberFilter]);

  const endpoint = bridgeReady ? bridge?.endpoint : undefined;
  const entryApp = publicApp && new URL(publicApp).origin !== bridge?.endpoint ? publicApp : undefined;
  const onlineRoute = unifiedInvites && hostedReady && entryApp && hosted ? { ...hosted, app: entryApp } : undefined;
  const onlineId = onlineRoute?.id;
  const onlineMailbox = onlineRoute?.mailbox;
  const onlineApp = onlineRoute?.app;
  useEffect(() => {
    if (!service || !unifiedInvites) return;
    const online = onlineId && onlineMailbox && onlineApp ? { id: onlineId, mailbox: onlineMailbox, app: onlineApp } : undefined;
    const issue = async (options: RemoteInviteOptions, stillAllowed: () => Promise<boolean>) => {
      const { key, link } = await issueUnifiedInvite(service, options, endpoint, online, stillAllowed);
      void service.invites.list().then(setOpenInvites, () => undefined);
      return { key, link };
    };
    return service.setInviteIssuer({ routes: { lan: Boolean(endpoint), internet: Boolean(online) }, issue });
  }, [service, unifiedInvites, endpoint, onlineId, onlineMailbox, onlineApp]);

  if (!service) return <div className="page"><p className="empty-row">{loadError || 'Opening the host store…'}</p></div>;
  const clients = service.clientDetails();
  const online = new Set(clients.map((client) => client.clientKey));
  const available = bridgeReady || Boolean(onlineRoute);
  const managedInvites = mode === 'lan' ? openInvites : openInvites.filter((row) => row.routes);

  return <div className="page">
    <div className="page-grid">
      <section aria-labelledby="share-title">
        <Head title="Sharing" id="share-title" />
        <Row label="Sharing"><span><input type="checkbox" aria-label="Share this receiver" checked={service.enabled}
          onChange={(event) => service.setEnabled(event.target.checked)} /> {service.enabled ? 'On' : 'Off'}</span></Row>
        <Readout label="Host key" items={[['Key', <span title={service.hostKey}>{fingerprint || '…'}</span>], ['Clients', String(clients.length)]]} />
        <p className="note">{unifiedInvites ? 'Create one invite for the routes available below. Invited devices try the local network first. Neither device needs an account.'
          : mode === 'internet' ? 'Use one invite to connect a device, even on the same Wi-Fi. Neither device needs an account.'
          : 'Use the LAN pairing bridge to create a single invite that works without internet access. The recipient only needs the invite.'}</p>

        {!unifiedInvites && internetAvailable && <div className="btns" role="group" aria-label="Sharing mode">
          <button type="button" className="btn" aria-pressed={mode === 'internet'} onClick={() => { setInternetOpened(true); setMode('internet'); }}>Invite link or key</button>
          <button type="button" className="btn" aria-pressed={mode === 'lan'} onClick={() => setMode('lan')}>LAN without internet</button>
        </div>}
        {unifiedInvites && internetAvailable && <details>
          <summary>Manage older internet and account access</summary>
          <InternetShare key={hosted?.id} service={service} revision={revision} manageOnly />
        </details>}
        {!unifiedInvites && internetOpened && <div hidden={mode !== 'internet'}><InternetShare service={service} revision={revision} /></div>}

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
        {unifiedInvites && <>
          <Head title="Hosted signaling" />
          <p className="note" aria-live="polite">{!receiverMailbox ? 'Internet signaling is not configured in this build.'
            : !entryApp ? 'Set a public HTTPS app URL separate from the LAN bridge to create internet invites.' : !hosted
            ? 'Register this receiver to add an internet route.' : hostedReady && enabled ? 'Internet route ready.' : enabled
              ? 'Internet route unavailable or still connecting.' : 'Turn on sharing to use the internet route.'}</p>
          {receiverMailbox && entryApp && !hosted && <form onSubmit={(event) => {
            event.preventDefault();
            void setup.run(async () => {
              const { server } = await registerLocalReceiver(service.hostKey, hostedName.trim());
              if (server.host_key !== service.hostKey) throw new Error('The hosted receiver key does not match this browser.');
              const mailbox = await hostedMailbox(service.hostKey, server.id);
              if (!mailbox) throw new Error('No hosted mailbox is available.');
              setHosted({ id: server.id, mailbox });
            }, 'Receiver registered.');
          }}>
            <Row label="Hosted receiver name"><input aria-label="Hosted receiver name" value={hostedName} maxLength={64}
              onChange={(event) => setHostedName(event.target.value)} /></Row>
            <button className="btn" type="submit" disabled={setup.busy || !hostedName.trim()}>Register for internet sharing</button>
          </form>}
          <Outcome message={setup.message} error={setup.error} />
        </>}
        <Head title={unifiedInvites ? 'New receiver invite' : 'New LAN invite'} />
        {unifiedInvites && <p className="note">Available routes: {!enabled ? 'None' : bridgeReady && onlineRoute ? 'Local network and internet' : bridgeReady
          ? 'Local network' : onlineRoute ? 'Internet' : 'None'}. {enabled && bridgeReady && (onlineRoute
            ? 'Without internet, open the app on the bridge and paste the same invite key.' : 'The LAN-only link opens the app on the bridge.')}</p>}
        <form onSubmit={(event) => {
          event.preventDefault();
          void invites.run(async () => {
            if (!service.enabled || !available) throw new Error('Connect at least one sharing route first.');
            const { hours, noExpiry, guest, guestMinutes, inviteName, hostComment } = fields;
            if (unifiedInvites) {
              setInvite(await issueUnifiedInvite(service, { role, label, hours: noExpiry ? null : hours, uses, inviteName, hostComment,
                ...(guest && { guestMinutes }) }, endpoint, onlineRoute));
            } else {
              if (!(await service.roles.resolve(role))) throw new Error('Unknown role.');
              const { invite: made, text } = await createInvite(service.identity, { role, label, ttlMs: noExpiry ? null : hours * 3600_000, endpoint });
              await service.invites.add({ id: made.id, role: made.role, label: made.label, expires: made.expires, maxUses: uses,
                boundAccess: true, inviteName, hostComment, ...(guest && { guestSeconds: guestMinutes * 60 }) });
              setInvite({ id: made.id, key: text, link: inviteLink(text) });
            }
            setOpenInvites(await service.invites.list());
          }, 'Invite created.');
        }}>
          <Row label="Role"><RoleSelect label="Invite role" value={role} onChange={setRole} custom={custom} /></Row>
          {unifiedInvites && role === 'owner' && <p className="note">Give this key only to your own trusted device. The Owner role can control the receiver and create guest invites.</p>}
          <Row label="Uses"><input type="number" aria-label="Invite uses" min={1} max={100} value={uses} onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} /></Row>
          <Row label="Receiver name"><input type="text" aria-label="Receiver name" value={label} maxLength={64} placeholder="Shown to the invited device"
            onChange={(event) => setLabel(event.target.value)} /></Row>
          <InviteFields fields={fields} onChange={setFields} />
            <div className="btns single"><button className="btn" type="submit" disabled={!enabled || !available || invites.busy || !label.trim()}>Create invite</button></div>
        </form>
        <Outcome message={invites.message} error={invites.error} />
        </>}
        {!unifiedInvites && mode === 'internet' && <Outcome message="" error={setup.error} />}
        {managedInvites.length > 0 && <table className="grid" aria-label="Open invites">
          <thead><tr><th>Invite name</th><th>Receiver name</th><th>Role</th><th>Used</th><th>Expires</th><th /></tr></thead>
          <tbody>{managedInvites.map((row) => <tr key={row.id}>
            <td className="wrap">{row.inviteName || '—'}{row.hostComment && <><br /><span className="muted">{row.hostComment}</span></>}</td>
            <td className="wrap">{row.label}{row.routes && <><br /><span className="muted">{row.routes.lan ? row.routes.mailbox ? 'Local network and internet' : 'Local network' : 'Internet'}</span></>}</td><td>{roleLabel(row.role, custom)}{row.guestSeconds ? ` · guest ${row.guestSeconds / 60} min` : ''}</td><td>{row.useCount ?? 0}/{row.maxUses ?? 1}</td>
            <td className="muted">{row.expires === null ? 'No expiry' : when(row.expires)}</td>
            <td><button type="button" className="btn small" aria-label={`Revoke invite ${row.inviteName || row.label}`}
              onClick={() => void actions.run(async () => {
                await service.revokeReceiverInvite(row.id);
                setInvite((shown) => shown?.id === row.id ? undefined : shown);
              }, 'Invite revoked.')}>Revoke</button></td>
          </tr>)}</tbody>
        </table>}
        {mode === 'lan' && invite && <div className="invite">
          <textarea className="code" aria-label="Invite text" readOnly rows={4} value={invite.key} onFocus={(event) => event.currentTarget.select()} />
          <div className="btns">
            <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(invite.key)}>Copy invite key</button>
            <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(invite.link)}>Copy link</button>
          </div>
          <QrCode text={invite.link} label="Invite QR code" />
        </div>}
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
