// SPDX-License-Identifier: GPL-3.0-or-later
import { buildDirectory, builtinRoles, InviteSignaling, RealtimeSignaling, roleFromRow, type CustomRole, type HostService, type PresenceEntry } from '@dsdweb/remote';
import type { RemoteDeviceRow, RemoteInviteGrantRow, RemoteInviteRow, RemoteMemberRow, RemoteRoleRow, RemoteServerRow } from '@dsdweb/sync';
import { useCallback, useEffect, useRef, useState } from 'react';
import { QrCode } from './qr-code';
import { directory, inviteLink, realtimeClient, useAccountSession } from './remote-internet';
import { RolesEditor, roleOptions, type RoleEntry } from './roles-editor';
import { Head, Outcome, Row, useRunner } from './ui';

const when = (iso: string | null) => iso ? new Date(iso).toLocaleString() : 'never';
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;
const refreshMs = 10_000;

/** Internet mode: the host signs in to register its receiver, issue invites and serve private signaling. */
export function InternetShare({ service, revision }: { service: HostService; revision: number }) {
  const session = useAccountSession();
  const [server, setServer] = useState<RemoteServerRow>();
  const [name, setName] = useState('My receiver');
  const [members, setMembers] = useState<RemoteMemberRow[]>([]);
  const [grants, setGrants] = useState<RemoteInviteGrantRow[]>([]);
  const [devices, setDevices] = useState<RemoteDeviceRow[]>([]);
  const [roles, setRoles] = useState<RemoteRoleRow[]>([]);
  const [invites, setInvites] = useState<RemoteInviteRow[]>([]);
  const [online, setOnline] = useState<PresenceEntry[]>([]);
  const [role, setRole] = useState('listener');
  const [hours, setHours] = useState(24);
  const [uses, setUses] = useState(1);
  const [guest, setGuest] = useState(false);
  const [guestMinutes, setGuestMinutes] = useState(60);
  const [link, setLink] = useState('');
  const [key, setKey] = useState('');
  const [problem, setProblem] = useState('');
  const setup = useRunner();
  const making = useRunner();
  const managing = useRunner();
  const signaling = useRef<RealtimeSignaling | undefined>(undefined);

  const userId = session?.userId;
  useEffect(() => {
    setServer(undefined);
    if (!directory || !userId) return;
    let current = true;
    directory.ownedServer(userId, service.hostKey).then((found) => { if (current) setServer(found); }, (failure: unknown) => { if (current) setProblem(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; };
  }, [userId, service.hostKey]);

  const serverId = server?.id;
  const reload = useCallback(async () => {
    if (!directory || !serverId) return;
    const [rows, nextInvites, nextGrants] = await Promise.all([directory.rows(serverId), directory.invites(serverId), directory.inviteGrants(serverId)]);
    setMembers(rows.members); setDevices(rows.devices); setRoles(rows.roles); setInvites(nextInvites);
    setGrants(nextGrants);
    signaling.current?.setMembers(rows.members.map((member) => member.user_id));
  }, [serverId]);
  useEffect(() => { void reload().catch(() => undefined); }, [reload, revision]);
  // A new member joins in the account, not on the host: pick it up, and keep the check on open connections current.
  useEffect(() => {
    if (!serverId || !service.enabled) return;
    const timer = setInterval(() => { void reload().then(() => service.directoryChanged()).catch(() => undefined); }, refreshMs);
    return () => clearInterval(timer);
  }, [serverId, service, service.enabled, reload]);

  // While sharing is on, answer offers on the channel of each member. The host reads the directory fresh for every decision: a
  // device counts only if its key proof verifies for exactly one account with a membership in force.
  const hostName = server?.name;
  useEffect(() => {
    setOnline([]);
    signaling.current = undefined;
    if (!directory || !serverId || !userId || !service.enabled) return;
    const backend = directory;
    const readDirectory = async () => {
      const [rows, grants] = await Promise.all([backend.rows(serverId), backend.inviteGrants(serverId)]);
      return buildDirectory({ ...rows, grants });
    };
    const mailbox = new InviteSignaling({ hostKey: service.hostKey, mailbox: {
      takeOffers: () => backend.takeInviteOffers(serverId),
      sendAnswer: (id, answer) => backend.sendInviteAnswer(serverId, id, answer),
    }, onError: (failure) => setProblem(failure instanceof Error ? failure.message : String(failure)) });
    const stopInvite = service.serveSignaling(mailbox, readDirectory);
    let stopAccount: (() => void) | undefined;
    let current = true;
    setProblem('');
    void realtimeClient().then(async (client) => {
      if (!current) return;
      const adapter = new RealtimeSignaling({
        client, serverId, hostKey: service.hostKey, name: hostName ?? '',
        onPresence: (entries) => setOnline(entries), onError: (failure) => setProblem(failure.message),
      });
      signaling.current = adapter;
      stopAccount = service.serveSignaling(adapter, readDirectory);
      adapter.setMembers((await directory!.members(serverId)).map((member) => member.user_id));
    }).catch((failure: unknown) => { if (current) setProblem(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; stopAccount?.(); stopInvite(); signaling.current = undefined; setOnline([]); };
  }, [serverId, hostName, userId, service, service.enabled]);

  if (!directory || !session) return <p className="note">Sign in from the status bar as the receiver owner to create an invite. The device using the invite does not need an account.</p>;

  const custom: RoleEntry[] = roles.flatMap((row) => {
    if (Object.hasOwn(builtinRoles, row.id)) return [];
    const parsed = roleFromRow(row);
    return parsed ? [{ id: row.id, role: parsed }] : [];
  });
  const label = (id: string) => (builtinRoles as Record<string, { name: string }>)[id]?.name ?? custom.find((entry) => entry.id === id)?.role.name ?? id;
  const onlineKeys = new Set(online.filter((entry) => entry.kind === 'member' && entry.key).map((entry) => entry.key));
  const connectedKeys = new Set(service.clientDetails().map((client) => client.clientKey));

  return <>
    {!server ? <form onSubmit={(event) => {
      event.preventDefault();
      void setup.run(async () => { setServer(await directory!.registerServer(name.trim(), service.hostKey)); }, 'Receiver registered.');
    }}>
      <p className="note">Registering adds this receiver's name and public key to your account. Radio data never goes through it.</p>
      <Row label="Name"><input type="text" aria-label="Internet receiver name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} /></Row>
      <div className="btns single"><button className="btn" type="submit" disabled={setup.busy || !name.trim()}>Register this receiver</button></div>
      <Outcome message={setup.message} error={setup.error} />
    </form> : <>
      <p className="note" aria-label="Internet status">{server.name} · {service.enabled ? 'Sharing on' : 'Turn sharing on so invited devices can connect.'}</p>
      <Head title="Invite key or link" />
      <form onSubmit={(event) => {
        event.preventDefault();
        void making.run(async () => {
          const token = await directory!.createInvite(server.id, { role, hours, uses, inviteOnly: true, ...(guest ? { guestMinutes } : {}) });
          setKey(`${token}.${service.hostKey}`);
          setLink(inviteLink(token, service.hostKey));
          await reload();
        }, 'Invite link created. It is shown once.');
      }}>
        <Row label="Role"><select aria-label="Internet invite role" value={role} onChange={(event) => setRole(event.target.value)}>
          {roleOptions(custom).map(({ id, name: roleName }) => <option key={id} value={id}>{roleName}</option>)}</select></Row>
        <Row label="Valid for (hours)"><input type="number" aria-label="Invite validity in hours" min={1} max={720} value={hours} onChange={(event) => setHours(Math.max(1, Math.min(720, Number(event.target.value) || 1)))} /></Row>
        <Row label="Uses"><input type="number" aria-label="Invite uses" min={1} max={100} value={uses} onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} /></Row>
        <Row label="Guest"><span><input type="checkbox" aria-label="Guest invite" checked={guest} onChange={(event) => setGuest(event.target.checked)} /> Membership ends by itself</span></Row>
        {guest && <Row label="Guest minutes"><input type="number" aria-label="Guest minutes" min={1} max={43200} value={guestMinutes} onChange={(event) => setGuestMinutes(Math.max(1, Math.min(43200, Number(event.target.value) || 1)))} /></Row>}
        <div className="btns single"><button className="btn" type="submit" disabled={making.busy}>Create invite link</button></div>
      </form>
      <Outcome message={making.message} error={making.error} />
      {link && <div className="invite">
        <textarea className="code" aria-label="Invite link" readOnly rows={3} value={link} onFocus={(event) => event.currentTarget.select()} />
        <div className="btns">
          <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(key)}>Copy invite key</button>
          <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(link)}>Copy link</button>
        </div>
        <QrCode text={link} label="Invite link QR code" />
        <p className="note">The recipient can open the link, scan the QR code or paste the invite key. No account or approval is needed.</p>
      </div>}

      <Head title="Open invites" id="internet-invites-title">{invites.length}</Head>
      {invites.length ? <table className="grid" aria-label="Internet invites">
        <thead><tr><th>Role</th><th>Used</th><th>Expires</th><th /></tr></thead>
        <tbody>{invites.map((row) => <tr key={row.id}>
          <td>{label(row.role_id)}{row.guest ? ` · guest ${Math.round((row.guest_seconds ?? 0) / 60)} min` : ''}</td><td>{row.use_count}/{row.max_uses}</td><td className="muted">{when(row.expires_at)}</td>
          <td><button type="button" className="btn small" aria-label={`Revoke ${label(row.role_id)} invite`}
            onClick={() => void managing.run(async () => { await directory!.deleteInvite(row.id); await reload(); await service.recheck(); }, 'Invite revoked.')}>Revoke</button></td>
        </tr>)}</tbody>
      </table> : <p className="empty-row">No open invites.</p>}

      <Head title="Invite devices">{grants.length}</Head>
      {grants.length ? <table className="grid" aria-label="Invite devices">
        <thead><tr><th>Device</th><th>Role</th><th>Until</th><th /></tr></thead>
        <tbody>{grants.map((grant) => <tr key={grant.id}>
          <td className="muted">{short(grant.device_key)}{connectedKeys.has(grant.device_key) && <span className="ok"> ● online</span>}</td>
          <td>{label(grant.role_id)}</td><td className="muted">{when(grant.expires_at)}</td>
          <td><button type="button" className="btn small" aria-label={`Revoke invite device ${short(grant.device_key)}`} disabled={managing.busy}
            onClick={() => void managing.run(async () => {
              await directory!.revokeInviteDevice(server.id, grant.id);
              await service.remove(grant.device_key);
              await reload();
            }, 'Invite device revoked.')}>Revoke</button></td>
        </tr>)}</tbody>
      </table> : <p className="empty-row">No invite devices yet.</p>}

      <Head title="Account members" id="internet-members-title">{members.length}</Head>
      {members.length ? <table className="grid" aria-label="Account members">
        <thead><tr><th>Device</th><th>Role</th><th>Until</th><th /></tr></thead>
        <tbody>{members.map((row) => {
          const keys = devices.filter((device) => device.user_id === row.user_id).map((device) => device.device_key);
          const isOnline = keys.some((key) => onlineKeys.has(key));
          const shown = short(keys.at(-1) ?? row.user_id);
          return <tr key={row.user_id}>
            <td className="muted" title={keys.join('\n')}>{shown}{isOnline && <span className="ok"> ● online</span>}</td>
            <td><select aria-label={`Role of ${shown}`} value={row.role_id} onChange={(event) => void managing.run(async () => {
              await directory!.setMemberRole(server.id, row.user_id, event.target.value);
              await reload(); service.directoryChanged();
            }, 'Role changed.')}>
              {roleOptions(custom).map(({ id, name: roleName }) => <option key={id} value={id}>{roleName}</option>)}
            </select></td>
            <td className="muted">{when(row.expires_at)}</td>
            <td><button type="button" className="btn small" aria-label={`Revoke member ${shown}`}
              onClick={() => void managing.run(async () => {
                // Delete the account row first, so the member cannot get back in, then close what is open.
                await directory!.removeMember(server.id, row.user_id);
                for (const key of keys) await service.remove(key);
                await reload();
              }, 'Member revoked.')}>Revoke</button></td>
          </tr>;
        })}</tbody>
      </table> : <p className="empty-row">No account members yet.</p>}
      <Outcome message={managing.message} error={managing.error} />

      <RolesEditor roles={custom} receivers={service.receivers()}
        onSave={async (id: string, value: CustomRole) => {
          await directory!.saveRole(server.id, { id, ...value });
          await reload(); service.directoryChanged();
        }}
        onDelete={async (id: string) => {
          if (members.some((member) => member.role_id === id) || invites.some((invite) => invite.role_id === id) || grants.some((grant) => grant.role_id === id)) throw new Error('The role is still used by a member or an invite.');
          await directory!.deleteRole(server.id, id);
          await reload();
        }} />
    </>}
    {problem && <p className="alert" role="alert">{problem}</p>}
  </>;
}
