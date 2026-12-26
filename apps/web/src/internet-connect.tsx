// SPDX-License-Identifier: GPL-3.0-or-later
import { decodeInvite, decodeReceiverInvite, InviteSignaling, inviteTokenHash, lanClientSignaling, openIdentity, RealtimeSignaling, receiverInvitePrefix, RemoteError, signDeviceClaim, signInviteClaim, type Identity } from '@dsdweb/remote';
import { InviteMailboxError, openInviteAccessStore, type RemoteServerRow, type SavedInviteAccess, type SavedReceiverInvite } from '@dsdweb/sync';
import { useEffect, useRef, useState } from 'react';
import { connectThrough, disconnect, forgetSavedReceiver, loadReconnectTarget, loadSavedReceiver, stopRememberedConnection, useRemote, type ReceiverRoute, type SavedReceiver } from './remote-client';
import {
  clearPendingJoin, directory, internetHostKey, inviteAccess, onJoinLink, parseJoinLink, pendingJoin, realtimeClient,
  receiverMailbox, rememberInternetHost, setPendingJoin, useAccountSession, type InternetInvite,
} from './remote-internet';
import { optionalRelay, relayEnabled } from './remote-relay';
import { hostedGuest } from './receiver-signaling';
import { Head, Outcome, Row, useRunner } from './ui';

const nameKey = 'dsdweb.remote.device-name';
const defaultName = () => { try { return localStorage.getItem(nameKey) ?? 'Browser'; } catch { return 'Browser'; } };
const identityName = (key: string) => `invite:${key}`;

async function withStore<T>(use: (store: Awaited<ReturnType<typeof openInviteAccessStore>>) => Promise<T>): Promise<T> {
  const store = await openInviteAccessStore();
  try { return await use(store); } finally { store.close(); }
}

function savedInternetReceiver(access: SavedInviteAccess, name: string, resume = false) {
  const backend = inviteAccess;
  if (!access.receiver || !backend) return;
  const { receiver, credential } = access;
  const hostKey = internetHostKey(receiver.server_id, receiver.host_key);
  const signaling = (identity: Identity) => new InviteSignaling({ identity, hostKey, name, mailbox: {
    async sendOffer(id, offer, signal) {
      try { await backend.sendOffer(credential, id, offer, signal); }
      catch (error) {
        if (error instanceof InviteMailboxError && error.code === '22023') {
          // The existing RPC gives the same error for a dead grant and an occupied mailbox.
          const presence = await backend.presence(credential, signal).catch(() => undefined);
          if (presence === null) throw new RemoteError('denied', 'Invite access is unavailable or another connection is still pending.');
          throw new RemoteError('busy', 'A receiver connection request is still pending.');
        }
        throw mailboxError(error);
      }
    },
    takeAnswer: (id, signal) => backend.takeAnswer(credential, id, signal).catch((error) => { throw mailboxError(error); }),
    presence: (signal) => backend.presence(credential, signal),
  } });
  const expiresAt = receiver.expires_at === null ? undefined : Date.parse(receiver.expires_at);
  return connectThrough(signaling, { host: hostKey, label: receiver.name }, name, {
    identityName: identityName(access.key), resume,
    access: { target: `invite:${access.key}`, signaling, expiresAt, onConnected: () => rememberInternetHost(receiver.server_id, hostKey),
      ...(relayEnabled && { relay: (signal) => optionalRelay((bounded) => backend.relayCredentials(receiver.server_id, credential, bounded), signal) }) },
  });
}

function mailboxError(error: unknown) {
  const transient = error instanceof InviteMailboxError && (error.status === 0 || error.status === 429 || error.status >= 500);
  return new RemoteError(transient ? 'timeout' : 'denied', transient ? 'Cannot reach internet signaling.' : 'The receiver did not accept this connection request.');
}

function savedLanReceiver(server: SavedReceiver, name: string, inviteId?: string, resume = false, admitted?: () => void) {
  const endpoint = server.endpoint;
  if (!endpoint) throw new Error('Ask the owner for a new LAN invite from their pairing bridge.');
  const saved = (identity: Identity) => lanClientSignaling(endpoint, identity, server.host, name);
  const initial = inviteId ? (identity: Identity) => lanClientSignaling(endpoint, identity, server.host, name, inviteId) : saved;
  return connectThrough(initial, server, name, {
    access: { target: `lan:${server.host}`, signaling: saved, onConnected: admitted },
    resume, needsAdmission: Boolean(inviteId),
  });
}

function connectReceiverInvite(server: SavedReceiverInvite, name: string, inviteId?: string, resume = false, admitted?: () => Promise<void>) {
  if (server.mailbox) internetHostKey(server.mailbox, server.host, server.host);
  return connectThrough(undefined, server, name, {
    identityName: `receiver:${server.key}`, resume, needsAdmission: inviteId !== undefined,
    access: { target: `receiver:${server.key}`, expiresAt: server.expires ?? undefined, onConnected: admitted,
      receiverRoutes() {
        const routes: ReceiverRoute[] = [];
        const { endpoint, mailbox, host } = server;
        if (endpoint) routes.push({ lan: true, signaling: (identity) => lanClientSignaling(endpoint, identity, host, name, inviteId) });
        const token = server.inviteId;
        if (!mailbox || !token || !receiverMailbox) return { routes, release() {} };
        const remote = hostedGuest(receiverMailbox.forGuest(mailbox, host, token), mailbox, token, host, name);
        routes.push({ signaling: (identity) => remote.signaling(identity, false) });
        if (relayEnabled) routes.push({ signaling: (identity) => remote.signaling(identity, true), relay: remote.relay, afterIceFailure: true });
        return { routes, release: remote.release };
      },
    },
  });
}

/** An invite opens the receiver automatically; this browser remembers the resulting device access for reconnects. */
export function InternetConnect({ opened }: { opened?: InternetInvite }) {
  const session = useAccountSession();
  const phase = useRemote((state) => state.phase);
  const [saved, setSaved] = useState<SavedInviteAccess[]>([]);
  const [receivers, setReceivers] = useState<SavedReceiverInvite[]>([]);
  const [lanReceiver, setLanReceiver] = useState(loadSavedReceiver);
  const [accounts, setAccounts] = useState<RemoteServerRow[]>([]);
  const [link, setLink] = useState('');
  const [name, setName] = useState(defaultName);
  const action = useRunner();
  const automatic = useRef<InternetInvite | undefined>(undefined);
  const typedInvite = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const userId = session?.userId;
  const retry = useRemote((state) => state.retry);
  const checkingPeer = useRemote((state) => state.checkingPeer);
  const connecting = phase === 'connecting';
  const busy = action.busy || connecting || phase === 'reconnecting';
  const entered = link.trim();
  const unifiedEntry = entered.startsWith(receiverInvitePrefix) || entered.includes(`#join=${receiverInvitePrefix}`) || entered.includes(`&join=${receiverInvitePrefix}`);

  function clearTypedInvite() {
    clearTimeout(typedInvite.current);
    typedInvite.current = undefined;
  }
  useEffect(() => clearTypedInvite, []);

  useEffect(() => {
    let current = true;
    void withStore((store) => Promise.all([store.list(), store.receiverInvites.list()])).then(([list, newReceivers]) => {
      if (current) { setSaved(list); setReceivers(newReceivers); }
    }, () => undefined);
    return () => { current = false; };
  }, []);
  useEffect(() => onJoinLink(() => {
    if (useRemote.getState().phase === 'reconnecting') stopRememberedConnection();
  }), []);
  useEffect(() => {
    let current = true;
    setAccounts([]);
    if (directory && userId) void directory.joinedServers(userId).then((list) => { if (current) setAccounts(list); }, () => undefined);
    return () => { current = false; };
  }, [userId]);
  useEffect(() => {
    let current = true;
    const resume = async () => {
      const target = loadReconnectTarget();
      if (!target || pendingJoin() || useRemote.getState().phase !== 'idle') return;
      try {
        if (target.startsWith('lan:')) {
          const server = loadSavedReceiver();
          if (server?.endpoint && target === `lan:${server.host}`) await savedLanReceiver(server, defaultName(), undefined, true);
          else stopRememberedConnection(target);
          return;
        }
        if (target.startsWith('receiver:')) {
          const receiver = await withStore((store) => store.receiverInvites.get(target.slice('receiver:'.length)));
          if (!current || pendingJoin() || useRemote.getState().phase !== 'idle' || loadReconnectTarget() !== target) return;
          if (receiver) await connectReceiverInvite(receiver, defaultName(), undefined, true);
          else stopRememberedConnection(target);
          return;
        }
        const access = await withStore((store) => store.get(target.slice('invite:'.length)));
        if (!current || pendingJoin() || useRemote.getState().phase !== 'idle' || loadReconnectTarget() !== target) return;
        if (access?.receiver && inviteAccess) await savedInternetReceiver(access, defaultName(), true);
        else stopRememberedConnection(target);
      } catch (error) {
        if (!current || loadReconnectTarget() !== target || useRemote.getState().phase !== 'idle') return;
        stopRememberedConnection(target);
        useRemote.setState({ phase: 'closed', error: error instanceof Error ? error.message : 'Could not open saved access.' });
      }
    };
    void resume();
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void resume(); };
    window.addEventListener('pageshow', restored);
    return () => { current = false; window.removeEventListener('pageshow', restored); };
  }, []);

  const deviceName = () => {
    const value = name.trim() || 'Browser';
    try { localStorage.setItem(nameKey, value); } catch { /* Storage may be disabled. */ }
    return value;
  };

  async function openSaved(access: SavedInviteAccess) {
    clearPendingJoin();
    setLink('');
    await savedInternetReceiver(access, deviceName());
  }

  async function openAccount(server: { id: string; name: string; host_key: string }) {
    const hostKey = internetHostKey(server.id, server.host_key);
    const name = deviceName();
    const attached = await connectThrough(async (identity) => new RealtimeSignaling({
      client: await realtimeClient(), serverId: server.id, hostKey, identity, userId, name,
    }), { host: hostKey, label: server.name }, name);
    if (attached) rememberInternetHost(server.id, hostKey);
  }

  async function openLan(server: SavedReceiver, inviteId?: string, admitted?: () => void) {
    if (!inviteId) { clearPendingJoin(); setLink(''); }
    if (await savedLanReceiver(server, deviceName(), inviteId, false, admitted)) {
      setLanReceiver(server);
      setLink('');
    }
  }

  function join(value: InternetInvite) {
    clearTypedInvite();
    return action.run(async () => {
      // A paste or submit also sets the pending link. Don't auto-open it again after a terminal refusal.
      automatic.current = value;
      setPendingJoin(value);
      if (value.receiver !== undefined) {
        const invite = await decodeReceiverInvite(value.receiver);
        const key = await inviteTokenHash(`${invite.host}:${invite.id}`);
        const saved = await withStore((store) => store.receiverInvites.get(key));
        const receiver = { key, host: invite.host, label: invite.label, endpoint: invite.endpoint,
          mailbox: invite.mailbox, inviteId: invite.mailbox ? invite.id : undefined, expires: invite.expires };
        await connectReceiverInvite(receiver, deviceName(), saved ? undefined : invite.id, false, async () => {
          await withStore((store) => store.receiverInvites.remember(receiver));
          setReceivers((old) => [...old.filter((item) => item.key !== key), receiver]);
          if (pendingJoin()?.receiver === value.receiver) clearPendingJoin();
          setLink('');
        });
        return;
      }
      if (value.lan !== undefined) {
        const invite = await decodeInvite(value.lan);
        await openLan({ host: invite.host, label: invite.label, endpoint: invite.endpoint }, invite.id, () => {
          if (pendingJoin()?.lan === value.lan) clearPendingJoin();
        });
        return;
      }
      if (!value.hostKey) {
        if (!userId || !directory) throw new Error('This older key has no receiver identity. Ask the owner for a new invite link.');
        const identity = await openIdentity('device');
        const proof = await signDeviceClaim(identity, { kind: 'invite', tokenHash: await inviteTokenHash(value.token) }, userId);
        const joined = await directory.redeem(value.token, identity.publicKey, proof);
        if (pendingJoin()?.token === value.token) clearPendingJoin();
        setLink('');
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
        if (saved.receiver) {
          internetHostKey(saved.receiver.server_id, saved.receiver.host_key, hostKey);
          return saved;
        }
        const proof = await signInviteClaim(identity, hostKey, key, saved.credential);
        const receiver = await backend.claim(value.token, hostKey, identity.publicKey, saved.credential, proof);
        internetHostKey(receiver.server_id, receiver.host_key, hostKey);
        const pinned = { ...receiver, host_key: hostKey };
        await store.remember(saved, pinned);
        return { ...saved, receiver: pinned };
      });
      if (pendingJoin()?.token === value.token) clearPendingJoin();
      setLink('');
      setSaved((old) => [...old.filter((item) => item.key !== access.key), access]);
      await savedInternetReceiver(access, deviceName());
    }, '');
  }

  function editInvite(text: string, composing = false) {
    setLink(text);
    clearTypedInvite();
    if (action.error) action.setError('');
    const pending = pendingJoin();
    if (pending && pending === automatic.current) clearPendingJoin();
    if (composing) return;
    const value = parseJoinLink(text);
    const key = value?.receiver;
    if (!key) return;
    typedInvite.current = setTimeout(() => {
      // A partial base64url string can parse as link text. Wait for a valid signed invite before starting.
      const attempt = typedInvite.current;
      void decodeReceiverInvite(key, 0).then(() => {
        if (typedInvite.current === attempt && !pendingJoin() && useRemote.getState().phase !== 'connected') void join(value);
      }, () => undefined);
    }, 250);
  }

  useEffect(() => {
    if (!opened || opened !== pendingJoin() || automatic.current === opened || busy) return;
    automatic.current = opened;
    if (opened.token !== undefined && !opened.hostKey && !userId) { setLink(opened.token); return; }
    setLink(opened.receiver ?? opened.lan ?? `${opened.token}${opened.hostKey ? `.${opened.hostKey}` : ''}`);
    void join(opened);
  });

  const connectionStatus = checkingPeer ? 'The receiver answered. Checking the WebRTC connection…'
    : !retry ? 'Connecting to the receiver…'
    : retry.state === 'offline' ? `This device is offline. Waiting to reconnect to ${retry.label}.`
    : retry.state === 'waiting' ? 'Waiting to retry automatically.'
    : retry.state === 'trying' ? `Reconnecting to ${retry.label}…`
    : `Reconnecting to ${retry.label}… Attempt ${retry.attempt} of ${retry.total}.`;
  const retryDetail = checkingPeer || !retry || retry.state === 'offline' ? ''
    : retry.detail ? `${retry.detail} `
    : retry.state === 'waiting' ? `${retry.label} hasn’t answered. ` : '';
  return <section aria-labelledby="internet-title">
    <Head title="Connect with an invite" id="internet-title" />
    {(retry || connecting) && <div className="btns">
      <p className="note" role="status">{retryDetail}{connectionStatus}</p>
      <button type="button" className="btn" onClick={() => { clearTypedInvite(); setLink(''); disconnect(); }}>Disconnect</button>
    </div>}
    <p className="note">Open the owner’s link or enter their invite key below. Receiver invites connect automatically on the local network or over the internet. No account is needed.</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      const value = parseJoinLink(link);
      if (value) void join(value);
      else void action.run(() => {
        throw new Error('Enter the invite key or link generated by the receiver owner.');
      }, '');
    }}>
      <label><span className="sr-only">Invite key or link</span>
        <textarea className="code" rows={2} value={link} spellCheck={false} placeholder="Enter the invite key or link"
          onChange={(event) => editInvite(event.target.value, (event.nativeEvent as InputEvent).isComposing)}
          onCompositionEnd={(event) => editInvite(event.currentTarget.value)} onPaste={(event) => {
            const text = event.clipboardData.getData('text');
            const value = parseJoinLink(text);
            if (!value) return;
            event.preventDefault();
            setLink(text);
            void join(value);
          }} disabled={busy} />
      </label>
      <Row label="Device name (optional)"><input type="text" aria-label="Device name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} disabled={busy} /></Row>
      {!unifiedEntry && <div className="btns single"><button className="btn go" type="submit" disabled={busy || !link.trim()}>
        {busy && !retry ? 'Connecting…' : 'Connect with invite'}</button></div>}
    </form>
    <Outcome message="" error={action.error} />
    {lanReceiver && <div className="btns">
      {lanReceiver.endpoint
        ? <button type="button" className="btn" disabled={busy} onClick={() => void action.run(() => openLan(lanReceiver), '')}>Reconnect to {lanReceiver.label}</button>
        : <p className="note">Ask the owner of {lanReceiver.label || 'your saved LAN receiver'} for a new invite.</p>}
      <button type="button" className="btn" disabled={busy && !retry && !connecting} onClick={() => { forgetSavedReceiver(); setLanReceiver(undefined); }}>Forget</button>
    </div>}
    {receivers.map((receiver) => <div key={receiver.key} className="btns">
      <button type="button" className="btn" disabled={busy || (receiver.expires !== null && receiver.expires <= Date.now())}
        onClick={() => void action.run(async () => { clearPendingJoin(); setLink(''); await connectReceiverInvite(receiver, deviceName()); }, '')}>
        Reconnect to {receiver.label}</button>
      <button type="button" className="btn" disabled={busy && !retry && !connecting} aria-label={`Forget ${receiver.label}`} onClick={() => {
        stopRememberedConnection(`receiver:${receiver.key}`);
        void withStore((store) => store.receiverInvites.forget(receiver.key)).then(() => setReceivers((old) => old.filter((item) => item.key !== receiver.key)),
          () => action.setError('Could not remove saved access.'));
      }}>Forget</button>
    </div>)}
    {saved.flatMap((access) => {
      const receiver = access.receiver;
      if (!receiver) return [];
      return <div key={access.key} className="btns">
        <button type="button" className="btn" disabled={busy || (receiver.expires_at !== null && Date.parse(receiver.expires_at) <= Date.now())}
          onClick={() => void action.run(() => openSaved(access), '')}>Reconnect to {receiver.name}</button>
        <button type="button" className="btn" disabled={busy && !retry && !connecting} aria-label={`Forget ${receiver.name}`} onClick={() => {
          stopRememberedConnection(`invite:${access.key}`);
          void withStore((store) => store.forget(access.key)).then(() => setSaved((old) => old.filter((item) => item.key !== access.key)),
            () => action.setError('Could not remove saved access.'));
        }}>Forget</button>
      </div>;
    })}
    {accounts.map((server) => <div className="btns single" key={server.id}>
      <button type="button" className="btn" disabled={busy} onClick={() => void action.run(() => openAccount(server), '')}>Connect to {server.name}</button>
    </div>)}
  </section>;
}
