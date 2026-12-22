// SPDX-License-Identifier: GPL-3.0-or-later
import { invitePrefix, maxInviteText, receiverInvitePrefix, type RealtimeClientLike } from '@dsdweb/remote';
import { createDeviceHost, createInviteAccess, createReceiverMailbox, createRemoteDirectory, createSyncClient, enableLocalHost, hostCredential, type AccountSession } from '@dsdweb/sync';
import { useEffect, useState } from 'react';
import { defaultAdapter, syncClient } from './account-sync';

const project = import.meta.env.VITE_SUPABASE_URL;
// A client with no Auth session: hosted share and remote invite RPCs always use the publishable key.
const inviteClient = import.meta.env.VITE_DSDWEB_INTERNET !== 'off' && project ? createSyncClient({
  VITE_SUPABASE_URL: project, VITE_SUPABASE_ANON_KEY: import.meta.env.VITE_SUPABASE_ANON_KEY,
}, { accessToken: async () => null }) : undefined;
export const internetAvailable = Boolean(inviteClient);
export const directory = inviteClient && syncClient && createRemoteDirectory(syncClient);
export const inviteAccess = inviteClient && createInviteAccess(inviteClient);
const unifiedEnabled = import.meta.env.VITE_DSDWEB_UNIFIED_INVITES === 'on';
// A rollback of the Share form must still serve and redeem already-issued receiver invites.
export const receiverMailbox = inviteClient && createReceiverMailbox(inviteClient);
export const unifiedInviteIssuer = () => unifiedEnabled && !(typeof __E2E__ !== 'undefined' && __E2E__
  && new URLSearchParams(location.search).has('legacy-share'));

export async function hostedMailbox(hostKey: string, receiver: string) {
  if (!receiverMailbox || !project) return undefined;
  const credential = await hostCredential(project, hostKey, false);
  return credential ? receiverMailbox.forHost(receiver, credential, hostKey) : undefined;
}

export async function localHost(hostKey: string, create = false) {
  if (!inviteClient || !project) return undefined;
  const credential = await hostCredential(project, hostKey, create);
  return credential ? createDeviceHost(inviteClient, credential, hostKey) : undefined;
}

export async function registerLocalReceiver(hostKey: string, name: string) {
  const host = await localHost(hostKey, true);
  if (!host) throw new Error('Internet sharing is not configured.');
  return { host, server: await host.register(name) };
}

export async function enableLocalReceiver(serverId: string, hostKey: string) {
  if (!syncClient || !inviteClient || !project) throw new Error('Legacy receiver access is not configured.');
  const credential = await hostCredential(project, hostKey, true);
  const server = await enableLocalHost(syncClient, serverId, hostKey, credential);
  return { host: createDeviceHost(inviteClient, credential, hostKey), server };
}

const joinKey = 'dsdweb.remote.join';
const tokenPattern = /^[A-Za-z0-9_-]{22,64}$/;
// 65-byte uncompressed NIST P-256 point, encoded by openIdentity as unpadded base64url.
const hostKeyPattern = /^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/;

export type InternetInvite = { token: string; hostKey?: string; lan?: never; receiver?: never }
  | { lan: string; token?: never; hostKey?: never; receiver?: never }
  | { receiver: string; token?: never; hostKey?: never; lan?: never };

/** New invites carry the host identity with the token. Old links and bare tokens still redeem. */
export function parseJoinLink(text: string): InternetInvite | undefined {
  const trimmed = text.trim();
  const match = /[#&]join=([^&\s]+)/.exec(trimmed);
  const key = match?.[1] ?? trimmed;
  if (key.startsWith(receiverInvitePrefix)) {
    const receiver = match ? key : key.replace(/\s+/g, '');
    return receiver.length <= maxInviteText && /^[A-Za-z0-9_-]+$/.test(receiver.slice(receiverInvitePrefix.length)) ? { receiver } : undefined;
  }
  if (key.startsWith(invitePrefix) && key.length <= maxInviteText && /^[A-Za-z0-9_-]+$/.test(key.slice(invitePrefix.length))) return { lan: key };
  const [token, hostKey, extra] = key.split('.');
  if (!token || !tokenPattern.test(token) || extra !== undefined) return undefined;
  if (hostKey !== undefined && !hostKeyPattern.test(hostKey)) return undefined;
  return { token, ...(hostKey ? { hostKey } : {}) };
}

export function inviteLink(token: string, hostKey?: string, base = `${location.origin}${location.pathname}${location.search}`): string {
  return `${base}#join=${token}${hostKey ? `.${hostKey}` : ''}`;
}

/** The deployer supplies the app page, independently of the signaling API and the issuing tab's origin. */
export function publicInviteAppUrl(configured: string | undefined): string | undefined {
  if (!configured) return;
  try {
    const url = new URL(configured.trim());
    if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href)) return;
    return url.href;
  } catch { return undefined; }
}

let pending: InternetInvite | undefined;

/**
 * The token travels in the URL fragment, which the browser never sends to a server. It is taken out of the address bar at once,
 * and kept for this tab only, so a failed or interrupted redemption can be retried.
 */
function takeFromLocation() {
  try {
    if (location.hash.includes('join=')) {
      pending = parseJoinLink(location.hash);
      history.replaceState(null, '', `${location.pathname}${location.search}`);
      if (pending) setPendingJoin(pending);
      else clearPendingJoin();
    } else pending = parseJoinLink(sessionStorage.getItem(joinKey) ?? '');
  } catch { /* Storage may be disabled. */ }
}
if (typeof location !== 'undefined') takeFromLocation();

export const pendingJoin = () => pending;
const joinListeners = new Set<(invite: InternetInvite) => void>();
/** Calls back when an invite link is opened in an already open tab. The fragment is parsed once, so every subscriber sees it. */
export function onJoinLink(listener: (invite: InternetInvite) => void): () => void {
  joinListeners.add(listener);
  return () => { joinListeners.delete(listener); };
}
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    if (!location.hash.includes('join=')) return;
    takeFromLocation();
    if (pending) for (const listener of joinListeners) listener(pending);
  });
}
export function clearPendingJoin() {
  pending = undefined;
  try { sessionStorage.removeItem(joinKey); } catch { /* Storage may be disabled. */ }
}
export function setPendingJoin(invite: InternetInvite) {
  pending = invite;
  const key = invite.receiver ?? invite.lan ?? (invite.hostKey ? `${invite.token}.${invite.hostKey}` : invite.token);
  try { if (key !== undefined) sessionStorage.setItem(joinKey, key); } catch { /* Storage may be disabled. */ }
}

const connectedHostKeys = new Map<string, string>();
const hostPinKey = (serverId: string) => `dsdweb.remote.host-pin.${serverId}`;

export function internetHostKey(serverId: string, directoryKey: string, inviteKey?: string): string {
  let saved = connectedHostKeys.get(serverId);
  try { saved ??= localStorage.getItem(hostPinKey(serverId)) ?? undefined; } catch { /* Storage may be disabled. */ }
  // A failed redemption must not let a later click on the joined receiver bypass the invite's pin.
  if (inviteKey && !saved) rememberInternetHost(serverId, inviteKey);
  if ((saved && saved !== directoryKey) || (inviteKey && inviteKey !== directoryKey)) {
    throw new Error('The receiver key does not match the invite or a previous connection. Ask the owner for a new invite.');
  }
  return inviteKey ?? saved ?? directoryKey;
}

/** Store a key received in an invite or proved by a completed handshake. */
export function rememberInternetHost(serverId: string, hostKey: string) {
  connectedHostKeys.set(serverId, hostKey);
  try { localStorage.setItem(hostPinKey(serverId), hostKey); } catch { /* Storage may be disabled. */ }
}

/** The signed-in account, or undefined. Re-renders on sign-in and sign-out only, not on token refresh. */
export function useAccountSession(): AccountSession | undefined {
  const [session, setSession] = useState<AccountSession>();
  useEffect(() => {
    if (!defaultAdapter) return;
    let live = true;
    const update = (next?: AccountSession) => { if (live) setSession((old) => old?.userId === next?.userId ? old : next); };
    void defaultAdapter.session().then(update, () => undefined);
    const off = defaultAdapter.onChange(update);
    return () => { live = false; off(); };
  }, []);
  return session;
}

/** The Supabase client, with the signed-in user's token set for Realtime authorization of private channels. */
export async function realtimeClient(): Promise<RealtimeClientLike> {
  if (!syncClient) throw new Error('Internet mode is not available.');
  await syncClient.realtime.setAuth();
  return syncClient as unknown as RealtimeClientLike;
}
