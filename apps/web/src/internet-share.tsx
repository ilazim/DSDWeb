// SPDX-License-Identifier: GPL-3.0-or-later
import { builtinRoles, inviteRoleIds, RealtimeSignaling, type BuiltinRoleId, type HostService, type PresenceEntry } from '@dsdweb/remote';
import type { RemoteInviteRow, RemoteMemberRow, RemoteServerRow } from '@dsdweb/sync';
import { useCallback, useEffect, useState } from 'react';
import { QrCode } from './qr-code';
import { directory, inviteLink, realtimeClient, useAccountSession } from './remote-internet';
import { Head, Outcome, Row, useRunner } from './ui';

const roleLabel = (id: string) => builtinRoles[id as BuiltinRoleId]?.name ?? id;
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString() : 'never';
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;

/** Internet mode of the Share tab: registers this receiver under the account, makes invite links and answers members over Realtime. */
export function InternetShare({ service, revision }: { service: HostService; revision: number }) {
  const session = useAccountSession();
  const [server, setServer] = useState<RemoteServerRow>();
  const [name, setName] = useState('My receiver');
  const [members, setMembers] = useState<RemoteMemberRow[]>([]);
  const [invites, setInvites] = useState<RemoteInviteRow[]>([]);
  const [online, setOnline] = useState<PresenceEntry[]>([]);
  const [role, setRole] = useState<BuiltinRoleId>('listener');
  const [hours, setHours] = useState(24);
  const [uses, setUses] = useState(1);
  const [guest, setGuest] = useState(false);
  const [guestMinutes, setGuestMinutes] = useState(60);
  const [link, setLink] = useState('');
  const [problem, setProblem] = useState('');
  const setup = useRunner();
  const making = useRunner();
  const managing = useRunner();

  const userId = session?.userId;
  useEffect(() => {
    setServer(undefined);
    if (!directory || !userId) return;
    let current = true;
    directory.ownedServer(userId, service.hostKey).then((found) => { if (current) setServer(found); }, (failure: unknown) => { if (current) setProblem(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; };
  }, [userId, service.hostKey]);

  const reload = useCallback(async () => {
    if (!directory || !server) return;
    const [nextMembers, nextInvites] = await Promise.all([directory.members(server.id), directory.invites(server.id)]);
    setMembers(nextMembers); setInvites(nextInvites);
  }, [server]);
  useEffect(() => { void reload().catch(() => undefined); }, [reload, revision]);

  // While sharing is on, answer offers that arrive on the server's channel. A device is let in only if the directory
  // lists it as a member right now, and the signed handshake in the connection still has to pass.
  const serverId = server?.id;
  const hostName = server?.name;
  useEffect(() => {
    setOnline([]);
    if (!directory || !serverId || !service.enabled) return;
    let stop: (() => void) | undefined;
    let current = true;
    setProblem('');
    void realtimeClient().then((client) => {
      if (!current) return;
      const signaling = new RealtimeSignaling({
        client, serverId, hostKey: service.hostKey, name: hostName ?? '',
        onPresence: (entries) => setOnline(entries), onError: (failure) => setProblem(failure.message),
      });
      stop = service.serveSignaling(signaling, async (clientKey) => {
        const found = await directory!.memberByDevice(serverId, clientKey);
        return found && Object.hasOwn(builtinRoles, found.role) ? { role: found.role as BuiltinRoleId } : undefined;
      });
    }, (failure: unknown) => setProblem(failure instanceof Error ? failure.message : String(failure)));
    return () => { current = false; stop?.(); setOnline([]); };
  }, [serverId, hostName, service, service.enabled]);

  if (!directory || !session) return <p className="note">Sign in from the status bar to share over the internet.</p>;

  const onlineKeys = new Set(online.filter((entry) => entry.kind === 'member' && entry.key).map((entry) => entry.key));
  const hostOnline = online.some((entry) => entry.kind === 'host');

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
      <p className="note" aria-label="Internet status">{server.name} · {service.enabled ? (hostOnline ? 'Online for members' : 'Connecting…') : 'Turn sharing on to accept members.'}</p>
      <Head title="Invite link" />
      <form onSubmit={(event) => {
        event.preventDefault();
        void making.run(async () => {
          const token = await directory!.createInvite(server.id, { role, hours, uses, ...(guest ? { guestMinutes } : {}) });
          setLink(inviteLink(token));
          await reload();
        }, 'Invite link created. It is shown once.');
      }}>
        <Row label="Role"><select aria-label="Internet invite role" value={role} onChange={(event) => setRole(event.target.value as BuiltinRoleId)}>
          {inviteRoleIds.map((id) => <option key={id} value={id}>{roleLabel(id)}</option>)}</select></Row>
        <Row label="Valid for (hours)"><input type="number" aria-label="Invite validity in hours" min={1} max={720} value={hours} onChange={(event) => setHours(Math.max(1, Math.min(720, Number(event.target.value) || 1)))} /></Row>
        <Row label="Uses"><input type="number" aria-label="Invite uses" min={1} max={100} value={uses} onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} /></Row>
        <Row label="Guest"><span><input type="checkbox" aria-label="Guest invite" checked={guest} onChange={(event) => setGuest(event.target.checked)} /> Membership ends by itself</span></Row>
        {guest && <Row label="Guest minutes"><input type="number" aria-label="Guest minutes" min={1} max={43200} value={guestMinutes} onChange={(event) => setGuestMinutes(Math.max(1, Math.min(43200, Number(event.target.value) || 1)))} /></Row>}
        <div className="btns single"><button className="btn" type="submit" disabled={making.busy}>Create invite link</button></div>
      </form>
      <Outcome message={making.message} error={making.error} />
      {link && <div className="invite">
        <textarea className="code" aria-label="Invite link" readOnly rows={3} value={link} onFocus={(event) => event.currentTarget.select()} />
        <div className="btns single"><button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(link)}>Copy link</button></div>
        <QrCode text={link} label="Invite link QR code" />
        <p className="note">The token is in the part of the link after #, which browsers do not send to any server. Only its hash is stored.</p>
      </div>}

      <Head title="Open invites" id="internet-invites-title">{invites.length}</Head>
      {invites.length ? <table className="grid" aria-label="Internet invites">
        <thead><tr><th>Role</th><th>Used</th><th>Expires</th><th /></tr></thead>
        <tbody>{invites.map((row) => <tr key={row.id}>
          <td>{roleLabel(row.role_id)}{row.guest ? ' · guest' : ''}</td><td>{row.use_count}/{row.max_uses}</td><td className="muted">{when(row.expires_at)}</td>
          <td><button type="button" className="btn small" aria-label={`Delete ${roleLabel(row.role_id)} invite`}
            onClick={() => void managing.run(async () => { await directory!.deleteInvite(row.id); await reload(); }, 'Invite deleted.')}>Delete</button></td>
        </tr>)}</tbody>
      </table> : <p className="empty-row">No open invites.</p>}

      <Head title="Account members" id="internet-members-title">{members.length}</Head>
      {members.length ? <table className="grid" aria-label="Account members">
        <thead><tr><th>Device</th><th>Role</th><th>Until</th><th /></tr></thead>
        <tbody>{members.map((row) => {
          const isOnline = row.device_keys.some((key) => onlineKeys.has(key));
          return <tr key={row.user_id}>
            <td className="muted" title={row.device_keys.join('\n')}>{short(row.device_keys.at(-1) ?? row.user_id)}{isOnline && <span className="ok"> ● online</span>}</td>
            <td>{roleLabel(row.role_id)}</td><td className="muted">{when(row.expires_at)}</td>
            <td><button type="button" className="btn small" aria-label={`Revoke member ${short(row.device_keys.at(-1) ?? row.user_id)}`}
              onClick={() => void managing.run(async () => {
                // Delete the account row first, so the member cannot get back in, then close what is open.
                await directory!.removeMember(server.id, row.user_id);
                for (const key of row.device_keys) await service.remove(key);
                await reload();
              }, 'Member revoked.')}>Revoke</button></td>
          </tr>;
        })}</tbody>
      </table> : <p className="empty-row">No account members yet.</p>}
      <Outcome message={managing.message} error={managing.error} />
    </>}
    {problem && <p className="alert" role="alert">{problem}</p>}
  </>;
}
