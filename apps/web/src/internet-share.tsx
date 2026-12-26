// SPDX-License-Identifier: GPL-3.0-or-later
import { buildDirectory, builtinRoles, grantIdFromDirectory, InviteSignaling, RealtimeSignaling, roleFromRow, verifyInviteClaim, type CustomRole, type HostService } from '@dsdweb/remote';
import type { DeviceHost, RemoteHostState, RemoteServerRow } from '@dsdweb/sync';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { initialInviteFields, InviteFields } from './invite-fields';
import { QrCode } from './qr-code';
import { directory, enableLocalReceiver, inviteLink, localHost, realtimeClient, registerLocalReceiver, useAccountSession } from './remote-internet';
import { optionalRelay, relayEnabled } from './remote-relay';
import { RolesEditor, roleOptions, type RoleEntry } from './roles-editor';
import { Head, Outcome, Row, useRunner } from './ui';

const when = (iso: string | null) => iso ? new Date(iso).toLocaleString() : 'never';
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;
const refreshMs = 10_000;

type DeviceReceiverAccess = ReturnType<DeviceHost['forReceiver']>;
type ReceiverAccess = Omit<DeviceReceiverAccess, 'relayCredentials'> & Partial<Pick<DeviceReceiverAccess, 'relayCredentials'>>;

function legacyAccess(serverId: string): ReceiverAccess {
  const backend = directory!;
  return {
    async state() {
      const [rows, invites, grants] = await Promise.all([backend.rows(serverId), backend.invites(serverId), backend.inviteGrants(serverId)]);
      return { ...rows, invites, grants };
    },
    createInvite: (options) => backend.createInvite(serverId, { ...options, inviteOnly: true }),
    deleteInvite: (id) => backend.deleteInvite(id),
    revokeInviteDevice: (id) => backend.revokeInviteDevice(serverId, id),
    takeInviteOffers: () => backend.takeInviteOffers(serverId),
    inviteClaims: () => backend.inviteClaims(serverId),
    finishInviteClaim: (id, accepted) => backend.finishInviteClaim(serverId, id, accepted),
    sendInviteAnswer: (id, answer) => backend.sendInviteAnswer(serverId, id, answer),
    saveRole: (role) => backend.saveRole(serverId, role),
    deleteRole: (id) => backend.deleteRole(serverId, id),
    setMemberRole: (id, role) => role === null ? backend.removeMember(serverId, id) : backend.setMemberRole(serverId, id, role),
  };
}

const errorText = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);

export function InternetShare({ service, revision, manageOnly = false }: { service: HostService; revision: number; manageOnly?: boolean }) {
  const userId = useAccountSession()?.userId;
  const [local, setLocal] = useState<{ host: DeviceHost; server: RemoteServerRow }>();
  const [legacy, setLegacy] = useState<{ userId: string; server: RemoteServerRow }>();
  const [useLegacy, setUseLegacy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('My receiver');
  const [state, setState] = useState<RemoteHostState>();
  const [role, setRole] = useState('listener');
  const [fields, setFields] = useState(initialInviteFields);
  const [uses, setUses] = useState(1);
  const [newInvite, setNewInvite] = useState<{ server: string; key: string; link: string }>();
  const [problem, setProblem] = useState('');
  const [lookupProblem, setLookupProblem] = useState('');
  const [realtimeProblem, setRealtimeProblem] = useState('');
  const [readyServer, setReadyServer] = useState<string>();
  const setup = useRunner();
  const making = useRunner();
  const managing = useRunner();
  const signaling = useRef<{ serverId: string; adapter: RealtimeSignaling } | undefined>(undefined);

  useEffect(() => {
    let current = true;
    void (async () => {
      const host = await localHost(service.hostKey);
      const server = await host?.receiver();
      if (current && host && server) setLocal({ host, server });
    })().catch((failure: unknown) => { if (current) setLookupProblem(errorText(failure)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [service.hostKey]);

  useEffect(() => {
    setLegacy(undefined);
    setUseLegacy(false);
    if (!directory || !userId) return;
    let current = true;
    void directory.ownedServer(userId, service.hostKey).then((server) => { if (current && server) setLegacy({ userId, server }); }, () => undefined);
    return () => { current = false; };
  }, [userId, service.hostKey]);

  const accountReceiver = userId && legacy?.userId === userId ? legacy.server : undefined;
  const hasBoth = Boolean(local && accountReceiver && local.server.id !== accountReceiver.id);
  const server = hasBoth && useLegacy ? accountReceiver : local?.server ?? accountReceiver;
  const serverId = server?.id;
  const deviceHost = local?.server.id === serverId ? local?.host : undefined;
  const backend = useMemo(() => serverId ? deviceHost?.forReceiver(serverId) ?? legacyAccess(serverId) : undefined, [deviceHost, serverId]);
  const legacyRealtime = Boolean(accountReceiver && accountReceiver.id === serverId);
  const reload = useCallback(async () => {
    if (!backend) return;
    const next = await backend.state();
    setState(next);
    if (signaling.current?.serverId === next.serverId) signaling.current.adapter.setMembers(next.members.map((member) => member.user_id));
  }, [backend]);
  useEffect(() => { void reload().catch(() => undefined); }, [reload, revision]);
  // Update the host's member list and test open connections against the current directory.
  useEffect(() => {
    if (!serverId || !service.enabled) return;
    const timer = setInterval(() => { void reload().then(() => service.directoryChanged()).catch(() => undefined); }, refreshMs);
    return () => clearInterval(timer);
  }, [serverId, service, service.enabled, reload]);

  const ready = service.enabled && serverId !== undefined && readyServer === serverId;
  useEffect(() => {
    setReadyServer(undefined);
    setRealtimeProblem('');
    signaling.current = undefined;
    if (!backend || !serverId || !service.enabled) return;
    let current = true;
    const readDirectory = async () => buildDirectory(await backend.state());
    const admitClaims = async () => {
      const claims = await backend.inviteClaims();
      await Promise.all(claims.map(async (claim) => {
        const accepted = await verifyInviteClaim(service.hostKey, claim) && !await service.members.isBanned(claim.device_key);
        if (current && service.enabled) await backend.finishInviteClaim(claim.id, accepted);
      }));
    };
    const mailbox = new InviteSignaling({ hostKey: service.hostKey, mailbox: {
      takeOffers: async () => {
        const [claims, offers] = await Promise.allSettled([admitClaims(), backend.takeInviteOffers()]);
        if (current) {
          setReadyServer(claims.status === 'fulfilled' && offers.status === 'fulfilled' ? serverId : undefined);
          setProblem(claims.status === 'rejected' ? errorText(claims.reason) : '');
        }
        if (offers.status === 'rejected') throw offers.reason;
        return offers.value;
      },
      sendAnswer: (id, answer) => backend.sendInviteAnswer(id, answer),
    }, onError: (failure) => setProblem(errorText(failure)) });
    const getRelay = relayEnabled ? backend.relayCredentials : undefined;
    const stopInvite = service.serveSignaling(mailbox, readDirectory, getRelay && (async ({ userId }, signal) => {
      const grantId = grantIdFromDirectory(userId);
      return grantId ? optionalRelay((bounded) => getRelay(grantId, bounded), signal) : undefined;
    }));
    let stopAccount: (() => void) | undefined;
    setProblem('');
    if (legacyRealtime) void realtimeClient().then(async (client) => {
      if (!current) return;
      const adapter = new RealtimeSignaling({
        client, serverId, hostKey: service.hostKey, identity: service.identity,
        onError: (failure) => { if (current) setRealtimeProblem(failure.message); },
      });
      signaling.current = { serverId, adapter };
      stopAccount = service.serveSignaling(adapter, readDirectory);
      const next = await backend.state();
      if (current) adapter.setMembers(next.members.map((member) => member.user_id));
    }).catch((failure: unknown) => { if (current) setRealtimeProblem(errorText(failure)); });
    return () => { current = false; stopAccount?.(); stopInvite(); signaling.current = undefined; };
  }, [backend, serverId, legacyRealtime, service, service.enabled]);

  const { members = [], devices = [], roles = [], invites = [], grants = [] } = state && state.serverId === serverId ? state : {};
  const custom: RoleEntry[] = roles.flatMap((row) => {
    if (Object.hasOwn(builtinRoles, row.id)) return [];
    const parsed = roleFromRow(row);
    return parsed ? [{ id: row.id, role: parsed }] : [];
  });
  const label = (id: string) => (builtinRoles as Record<string, { name: string }>)[id]?.name ?? custom.find((entry) => entry.id === id)?.role.name ?? id;
  const connectedKeys = new Set(service.clientDetails().map((client) => client.clientKey));

  return <>
    {loading ? <p className="note">Checking this browser’s receiver…</p> : !server || !backend ? <form onSubmit={(event) => {
      event.preventDefault();
      void setup.run(async () => {
        setLocal(await registerLocalReceiver(service.hostKey, name.trim()));
        setLookupProblem('');
      }, 'Receiver registered.');
    }}>
      <p className="note">Register this browser to create internet invites. Anyone you invite can connect without an account.</p>
      <Row label="Name"><input type="text" aria-label="Internet receiver name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} /></Row>
      <div className="btns single"><button className="btn" type="submit" disabled={setup.busy || !name.trim()}>Register this receiver</button></div>
      <Outcome message={setup.message} error={setup.error || lookupProblem} />
    </form> : <>
      <p className="note" aria-live="polite" aria-label="Internet status">{server.name} · {ready ? 'Ready for invites' : service.enabled ? 'Connecting to signaling…' : 'Turn on Share this receiver to create an invite.'}</p>
      {hasBoth && <Row label="Hosted receiver"><select value={useLegacy ? 'account' : 'browser'} aria-label="Hosted receiver" onChange={(event) => setUseLegacy(event.target.value === 'account')}>
        <option value="browser">Browser receiver</option>
        <option value="account">Legacy account receiver</option>
      </select></Row>}
      {!local && <>
        <p className="note">This receiver was registered to your account. Enable management on this browser to keep using its device invites when you sign out.</p>
        <button type="button" className="btn" disabled={setup.busy} onClick={() => void setup.run(async () => {
          setLocal(await enableLocalReceiver(server.id, service.hostKey));
        }, 'Browser management enabled.')}>Manage from this browser</button>
        <Outcome message={setup.message} error={setup.error} />
      </>}
      {!manageOnly && <>
      <Head title="Invite key or link" />
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        void making.run(async () => {
          const { hours, noExpiry, guest, guestMinutes, inviteName, hostComment } = fields;
          const token = await backend.createInvite({ role, hours: noExpiry ? null : hours, uses, inviteName, hostComment,
            ...(guest ? { guestMinutes } : {}) });
          setNewInvite({ server: server.id, key: `${token}.${service.hostKey}`, link: inviteLink(token, service.hostKey) });
          await reload();
        }, 'Invite link created. It is shown once.');
      }}>
        <Row label="Role"><select aria-label="Internet invite role" value={role} onChange={(event) => setRole(event.target.value)}>
          {roleOptions(custom).map(({ id, name: roleName }) => <option key={id} value={id}>{roleName}</option>)}</select></Row>
        <Row label="Uses"><input type="number" aria-label="Invite uses" min={1} max={100} value={uses} onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} /></Row>
        <InviteFields fields={fields} onChange={setFields} />
        <div className="btns single"><button className="btn" type="submit" disabled={making.busy || !ready}>Create invite link</button></div>
      </form>
      <Outcome message={making.message} error={making.error} />
      {newInvite?.server === server.id && <div className="invite">
        <textarea className="code" aria-label="Invite link" readOnly rows={3} value={newInvite.link} onFocus={(event) => event.currentTarget.select()} />
        <div className="btns">
          <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(newInvite.key)}>Copy invite key</button>
          <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(newInvite.link)}>Copy link</button>
        </div>
        <QrCode text={newInvite.link} label="Invite link QR code" />
        <p className="note">Keep this browser tab open with sharing on. The recipient can open the link, scan the QR code or paste the invite key. No account or approval is needed.</p>
      </div>}

      </>}
      <Head title="Issued invites" id="internet-invites-title">{invites.length}</Head>
      {invites.length ? <table className="grid" aria-label="Internet invites">
        <thead><tr><th>Invite name</th><th>Role</th><th>Used</th><th>Expires</th><th /></tr></thead>
        <tbody>{invites.map((row) => <tr key={row.id}>
          <td className="wrap">{row.invite_name || '—'}{row.host_comment && <><br /><span className="muted">{row.host_comment}</span></>}</td>
          <td>{label(row.role_id)}{row.guest ? ` · guest ${Math.round((row.guest_seconds ?? 0) / 60)} min` : ''}</td><td>{row.use_count}/{row.max_uses}</td><td className="muted">{row.expires_at ? when(row.expires_at) : 'No expiry'}</td>
          <td><button type="button" className="btn small" aria-label={`Revoke ${row.invite_name || label(row.role_id)} invite`}
            disabled={managing.busy}
            onClick={() => void managing.run(async () => {
              await backend.deleteInvite(row.id);
              await service.disconnectInternetInvite(row.id);
              await reload(); await service.recheck();
            }, 'Invite revoked.')}>Revoke</button></td>
        </tr>)}</tbody>
      </table> : <p className="empty-row">No invites yet.</p>}

      <Head title="Invite devices">{grants.length}</Head>
      {grants.length ? <table className="grid" aria-label="Invite devices">
        <thead><tr><th>Device</th><th>Role</th><th>Until</th><th /></tr></thead>
        <tbody>{grants.map((grant) => <tr key={grant.id}>
          <td className="muted">{short(grant.device_key)}{connectedKeys.has(grant.device_key) && <span className="ok"> ● online</span>}</td>
          <td>{label(grant.role_id)}</td><td className="muted">{when(grant.expires_at)}</td>
          <td><button type="button" className="btn small" aria-label={`Revoke invite device ${short(grant.device_key)}`} disabled={managing.busy}
            onClick={() => void managing.run(async () => {
               await backend.revokeInviteDevice(grant.id);
              await service.remove(grant.device_key);
              await reload();
            }, 'Invite device revoked.')}>Revoke</button></td>
        </tr>)}</tbody>
      </table> : <p className="empty-row">No invite devices yet.</p>}

      {members.length > 0 && <>
      <Head title="Legacy account members" id="internet-members-title">{members.length}</Head>
      <table className="grid" aria-label="Account members">
        <thead><tr><th>Device</th><th>Role</th><th>Until</th><th /></tr></thead>
        <tbody>{members.map((row) => {
          const keys = devices.filter((device) => device.user_id === row.user_id).map((device) => device.device_key);
          const isOnline = service.accountOnline(row.user_id);
          const shown = short(keys.at(-1) ?? row.user_id);
          return <tr key={row.user_id}>
            <td className="muted" title={keys.join('\n')}>{shown}{isOnline && <span className="ok"> ● online</span>}</td>
            <td><select aria-label={`Role of ${shown}`} value={row.role_id} onChange={(event) => void managing.run(async () => {
               await backend.setMemberRole(row.user_id, event.target.value);
              await reload(); service.directoryChanged();
            }, 'Role changed.')}>
              {roleOptions(custom).map(({ id, name: roleName }) => <option key={id} value={id}>{roleName}</option>)}
            </select></td>
            <td className="muted">{when(row.expires_at)}</td>
            <td><button type="button" className="btn small" aria-label={`Revoke member ${shown}`}
              onClick={() => void managing.run(async () => {
                // Delete the account row first, so the member cannot get back in, then close what is open.
                 await backend.setMemberRole(row.user_id, null);
                for (const key of keys) await service.remove(key);
                await reload();
              }, 'Member revoked.')}>Revoke</button></td>
          </tr>;
        })}</tbody>
      </table></>}
      <Outcome message={managing.message} error={managing.error} />

      <RolesEditor roles={custom} receivers={service.receivers()}
        onSave={async (id: string, value: CustomRole) => {
           await backend.saveRole({ id, ...value });
          await reload(); service.directoryChanged();
        }}
        onDelete={async (id: string) => {
          if (members.some((member) => member.role_id === id) || invites.some((invite) => invite.role_id === id) || grants.some((grant) => grant.role_id === id)) throw new Error('The role is still used by a member or an invite.');
           await backend.deleteRole(id);
          await reload();
        }} />
    </>}
    {problem && <p className="alert" role="alert">{problem}</p>}
    {realtimeProblem && <p className="alert" role="alert">Legacy account signaling: {realtimeProblem}</p>}
  </>;
}
