// SPDX-License-Identifier: GPL-3.0-or-later
import { decodeInvite, InviteSignaling, inviteTokenHash, lanClientSignaling, openIdentity, RealtimeSignaling, signDeviceClaim } from '@dsdweb/remote';
import { openInviteAccessStore, type RemoteServerRow, type SavedInviteAccess } from '@dsdweb/sync';
import { useEffect, useRef, useState } from 'react';
import { connectThrough, forgetSavedReceiver, loadSavedReceiver, useRemote, type SavedReceiver } from './remote-client';
import {
  clearPendingJoin, directory, internetHostKey, inviteAccess, parseJoinLink, pendingJoin, realtimeClient,
  rememberInternetHost, setPendingJoin, useAccountSession, type InternetInvite,
} from './remote-internet';
import { Head, Outcome, Row, useRunner } from './ui';

const nameKey = 'dsdweb.remote.device-name';
const defaultName = () => { try { return localStorage.getItem(nameKey) ?? 'Browser'; } catch { return 'Browser'; } };
const identityName = (key: string) => `invite:${key}`;

async function withStore<T>(use: (store: Awaited<ReturnType<typeof openInviteAccessStore>>) => Promise<T>): Promise<T> {
  const store = await openInviteAccessStore();
  try { return await use(store); } finally { store.close(); }
}

/** An invite opens the receiver automatically; this browser remembers the resulting device access for reconnects. */
export function InternetConnect({ opened }: { opened?: InternetInvite }) {
  const session = useAccountSession();
  const phase = useRemote((state) => state.phase);
  const [saved, setSaved] = useState<SavedInviteAccess[]>([]);
  const [lanReceiver, setLanReceiver] = useState(loadSavedReceiver);
  const [accounts, setAccounts] = useState<RemoteServerRow[]>([]);
  const [link, setLink] = useState('');
  const [name, setName] = useState(defaultName);
  const action = useRunner();
  const automatic = useRef<InternetInvite | undefined>(undefined);
  const userId = session?.userId;
  const busy = action.busy || phase === 'connecting';

  useEffect(() => {
    let current = true;
    void withStore((store) => store.list()).then((list) => { if (current) setSaved(list); }, () => undefined);
    return () => { current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    setAccounts([]);
    if (directory && userId) void directory.joinedServers(userId).then((list) => { if (current) setAccounts(list); }, () => undefined);
    return () => { current = false; };
  }, [userId]);

  const deviceName = () => {
    const value = name.trim() || 'Browser';
    try { localStorage.setItem(nameKey, value); } catch { /* Storage may be disabled. */ }
    return value;
  };

  async function openSaved(access: SavedInviteAccess) {
    const backend = inviteAccess;
    if (!access.receiver || !backend) return;
    const { receiver, credential } = access;
    const hostKey = internetHostKey(receiver.server_id, receiver.host_key);
    const name = deviceName();
    const attached = await connectThrough((identity) => new InviteSignaling({ identity, hostKey, name, mailbox: {
      sendOffer: (id, offer) => backend.sendOffer(credential, id, offer),
      takeAnswer: (id) => backend.takeAnswer(credential, id),
      presence: () => backend.presence(credential),
    } }), { host: hostKey, label: receiver.name }, name, identityName(access.key));
    if (attached) rememberInternetHost(receiver.server_id, hostKey);
  }

  async function openAccount(server: { id: string; name: string; host_key: string }) {
    const hostKey = internetHostKey(server.id, server.host_key);
    const name = deviceName();
    const attached = await connectThrough(async (identity) => new RealtimeSignaling({
      client: await realtimeClient(), serverId: server.id, hostKey, identity, userId, name,
    }), { host: hostKey, label: server.name }, name);
    if (attached) rememberInternetHost(server.id, hostKey);
  }

  async function openLan(server: SavedReceiver, inviteId?: string) {
    const endpoint = server.endpoint;
    if (!endpoint) throw new Error('Ask the owner for a new LAN invite from their pairing bridge.');
    const name = deviceName();
    if (await connectThrough((identity) => lanClientSignaling(endpoint, identity, server.host, name, inviteId), server, name)) {
      setLanReceiver(server);
      clearPendingJoin();
      setLink('');
    }
  }

  function join(value: InternetInvite) {
    return action.run(async () => {
      setPendingJoin(value);
      if (value.lan !== undefined) {
        const invite = await decodeInvite(value.lan);
        await openLan({ host: invite.host, label: invite.label, endpoint: invite.endpoint }, invite.id);
        return;
      }
      if (!value.hostKey) {
        if (!userId || !directory) throw new Error('This older key has no receiver identity. Ask the owner for a new invite link.');
        const identity = await openIdentity('device');
        const proof = await signDeviceClaim(identity, { kind: 'invite', tokenHash: await inviteTokenHash(value.token) }, userId);
        const joined = await directory.redeem(value.token, identity.publicKey, proof);
        clearPendingJoin(); setLink('');
        await openAccount({ id: joined.server_id, name: joined.name, host_key: joined.host_key });
        return;
      }
      const hostKey = value.hostKey;
      const backend = inviteAccess;
      if (!backend) throw new Error('Invite-only access is unavailable.');
      const key = await inviteTokenHash(value.token);
      const identity = await openIdentity(identityName(key));
      const access = await withStore(async (store) => {
        const saved = await store.prepare(key);
        const receiver = await backend.claim(value.token, hostKey, identity.publicKey, saved.credential);
        internetHostKey(receiver.server_id, receiver.host_key, hostKey);
        const pinned = { ...receiver, host_key: hostKey };
        await store.remember(saved, pinned);
        return { ...saved, receiver: pinned };
      });
      clearPendingJoin(); setLink('');
      setSaved((old) => [...old.filter((item) => item.key !== access.key), access]);
      await openSaved(access);
    }, '');
  }

  useEffect(() => {
    if (!opened || opened !== pendingJoin() || automatic.current === opened || busy) return;
    automatic.current = opened;
    if (opened.lan === undefined && !opened.hostKey && !userId) { setLink(opened.token); return; }
    setLink(opened.lan ?? `${opened.token}${opened.hostKey ? `.${opened.hostKey}` : ''}`);
    void join(opened);
  });

  return <section aria-labelledby="internet-title">
    <Head title="Connect with an invite" id="internet-title" />
    <p className="note">Open the owner’s link or paste their invite key below. The same form works on a local network or over the internet. No account is needed.</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      const value = parseJoinLink(link);
      if (value) void join(value);
      else void action.run(() => {
        throw new Error('Enter the invite key or link generated by the receiver owner.');
      }, '');
    }}>
      <label><span className="sr-only">Invite key or link</span>
        <textarea className="code" rows={2} value={link} spellCheck={false} placeholder="Paste the invite key or link"
          onChange={(event) => setLink(event.target.value)} onPaste={(event) => {
            const text = event.clipboardData.getData('text');
            const value = parseJoinLink(text);
            if (!value) return;
            event.preventDefault();
            setLink(text);
            void join(value);
          }} disabled={busy} />
      </label>
      <Row label="Device name (optional)"><input type="text" aria-label="Device name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} disabled={busy} /></Row>
      <div className="btns single"><button className="btn go" type="submit" disabled={busy || !link.trim()}>
        {busy ? 'Connecting…' : 'Connect with invite'}</button></div>
    </form>
    <Outcome message="" error={action.error} />
    {lanReceiver && <div className="btns">
      {lanReceiver.endpoint
        ? <button type="button" className="btn" disabled={busy} onClick={() => void action.run(() => openLan(lanReceiver), '')}>Reconnect to {lanReceiver.label}</button>
        : <p className="note">Ask the owner of {lanReceiver.label || 'your saved LAN receiver'} for a new invite.</p>}
      <button type="button" className="btn" disabled={busy} onClick={() => { forgetSavedReceiver(); setLanReceiver(undefined); }}>Forget</button>
    </div>}
    {saved.flatMap((access) => {
      const receiver = access.receiver;
      if (!receiver) return [];
      return <div key={access.key} className="btns">
        <button type="button" className="btn" disabled={busy || (receiver.expires_at !== null && Date.parse(receiver.expires_at) <= Date.now())}
          onClick={() => void action.run(() => openSaved(access), '')}>Reconnect to {receiver.name}</button>
        <button type="button" className="btn" disabled={busy} aria-label={`Forget ${receiver.name}`} onClick={() => void action.run(async () => {
          await withStore((store) => store.forget(access.key));
          setSaved((old) => old.filter((item) => item.key !== access.key));
        }, '')}>Forget</button>
      </div>;
    })}
    {accounts.map((server) => <div className="btns single" key={server.id}>
      <button type="button" className="btn" disabled={busy} onClick={() => void action.run(() => openAccount(server), '')}>Connect to {server.name}</button>
    </div>)}
  </section>;
}
