// SPDX-License-Identifier: GPL-3.0-or-later
import { inviteTokenHash, keyFingerprint, openIdentity, RealtimeSignaling, signDeviceClaim } from '@dsdweb/remote';
import type { RemoteServerRow } from '@dsdweb/sync';
import { useCallback, useEffect, useState } from 'react';
import { connectThrough } from './remote-client';
import { clearPendingJoin, directory, internetHostKey, parseJoinLink, pendingJoin, realtimeClient, rememberInternetHost, setPendingJoin, useAccountSession } from './remote-internet';
import { Head, Outcome, Readout, Row, useRunner } from './ui';

const deviceKey = 'dsdweb.remote.device-name';
const defaultName = () => { try { return localStorage.getItem(deviceKey) ?? 'Browser'; } catch { return 'Browser'; } };

/** Internet mode of the Remote tab: redeem an invite link with the signed-in account, then connect through Realtime signaling. */
export function InternetConnect() {
  const session = useAccountSession();
  const [servers, setServers] = useState<RemoteServerRow[]>([]);
  const [link, setLink] = useState('');
  const [name, setName] = useState(defaultName);
  const [fingerprints, setFingerprints] = useState<Record<string, string>>({});
  const [token, setToken] = useState(pendingJoin);
  const redeem = useRunner();
  const connect = useRunner();

  const userId = session?.userId;
  const load = useCallback(async () => {
    if (!directory || !userId) { setServers([]); return; }
    setServers(await directory.joinedServers(userId));
  }, [userId]);
  useEffect(() => { void load().catch(() => undefined); }, [load]);
  useEffect(() => {
    let current = true;
    void Promise.all(servers.map(async (server) => [server.id, await keyFingerprint(server.host_key)] as const))
      .then((pairs) => { if (current) setFingerprints(Object.fromEntries(pairs)); }, () => undefined);
    return () => { current = false; };
  }, [servers]);

  const open = async (server: { id: string; name: string; host_key: string }, inviteKey?: string) => {
    const hostKey = internetHostKey(server.id, server.host_key, inviteKey);
    try { localStorage.setItem(deviceKey, name); } catch { /* Storage may be disabled. */ }
    const connected = await connectThrough(async (identity) => new RealtimeSignaling({
      client: await realtimeClient(), serverId: server.id, hostKey, identity, userId, name: name.trim() || 'Browser',
    }), { host: hostKey, label: server.name }, name);
    if (connected) rememberInternetHost(server.id, hostKey);
  };

  if (!directory) return null;
  if (!session) {
    return <section aria-labelledby="internet-title">
      <Head title="Internet" id="internet-title" />
      <p className="note">{token ? 'You have an invite link. Sign in from the status bar to accept it.' : 'Sign in from the status bar to connect to a receiver over the internet.'}</p>
    </section>;
  }

  return <section aria-labelledby="internet-title">
    <Head title="Internet" id="internet-title" />
    <Row label="Device name"><input type="text" aria-label="Internet device name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} /></Row>
    <form onSubmit={(event) => {
      event.preventDefault();
      const value = token ?? parseJoinLink(link);
      void redeem.run(async () => {
        if (!value) throw new Error('That is not an invite link.');
        const identity = await openIdentity('device');
        if (!userId) throw new Error('Sign in first.');
        // Proof that this device holds its key: a signature over the invite and the account, checked by the host.
        const proof = await signDeviceClaim(identity, { kind: 'invite', tokenHash: await inviteTokenHash(value.token) }, userId);
        const joined = await directory!.redeem(value.token, identity.publicKey, proof);
        internetHostKey(joined.server_id, joined.host_key, value.hostKey);
        clearPendingJoin(); setToken(undefined); setLink('');
        await load();
        await open({ id: joined.server_id, name: joined.name, host_key: joined.host_key }, value.hostKey);
      }, 'Joined. Connecting…');
    }}>
      {token ? <p className="note" role="status">An invite link is ready to accept.</p>
        : <textarea className="code" aria-label="Internet invite link" rows={2} value={link} spellCheck={false} placeholder="Paste the invite link"
          onChange={(event) => { setLink(event.target.value); const parsed = parseJoinLink(event.target.value); if (parsed) setPendingJoin(parsed); else clearPendingJoin(); }} />}
      <div className="btns">
        <button className="btn go" type="submit" disabled={redeem.busy || (!token && !parseJoinLink(link))}>Accept invite</button>
        {token && <button type="button" className="btn" onClick={() => { clearPendingJoin(); setToken(undefined); }}>Discard</button>}
      </div>
    </form>
    <Outcome message={redeem.message} error={redeem.error} />

    {servers.length ? servers.map((server) => <div key={server.id}>
      <Readout label={`Receiver ${server.name}`} items={[['Receiver', server.name], ['Key', fingerprints[server.id] || '…']]} />
      <div className="btns single"><button type="button" className="btn go" disabled={connect.busy}
        onClick={() => void connect.run(() => open(server), 'Connecting…')}>Connect to {server.name}</button></div>
    </div>) : <p className="empty-row">No receivers joined yet.</p>}
    <Outcome message="" error={connect.error} />
  </section>;
}
