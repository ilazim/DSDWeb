// SPDX-License-Identifier: GPL-3.0-or-later
import type { RealtimeClientLike } from '@dsdweb/remote';
import { createRemoteDirectory, type AccountSession } from '@dsdweb/sync';
import { useEffect, useState } from 'react';
import { defaultAdapter, syncClient } from './account-sync';

/** Internet mode needs the hosted project. Without its configuration (the accounts flag is off) it stays hidden. */
export const internetAvailable = Boolean(syncClient && defaultAdapter);
export const directory = syncClient && createRemoteDirectory(syncClient);

const joinKey = 'dsdweb.remote.join';
const tokenPattern = /^[A-Za-z0-9_-]{22,64}$/;

/** The token of an invite link (`…#join=<token>`) or a bare token; undefined for anything else. */
export function parseJoinLink(text: string): string | undefined {
  const trimmed = text.trim();
  const match = /[#&]join=([^&\s]+)/.exec(trimmed);
  const token = match ? match[1] : trimmed;
  return tokenPattern.test(token) ? token : undefined;
}

export function inviteLink(token: string, base = `${location.origin}${location.pathname}`): string {
  return `${base}#join=${token}`;
}

let pending: string | undefined;

/**
 * The token travels in the URL fragment, which the browser never sends to a server. It is taken out of the address bar at once,
 * and kept for this tab only, so that a sign-in in between does not lose it.
 */
function takeFromLocation() {
  try {
    const token = location.hash.includes('join=') ? parseJoinLink(location.hash) : undefined;
    if (token) {
      pending = token;
      sessionStorage.setItem(joinKey, token);
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    } else pending = sessionStorage.getItem(joinKey) ?? undefined;
  } catch { /* Storage may be disabled. */ }
}
if (typeof location !== 'undefined' && internetAvailable) takeFromLocation();

export const pendingJoin = () => pending;
export function clearPendingJoin() {
  pending = undefined;
  try { sessionStorage.removeItem(joinKey); } catch { /* Storage may be disabled. */ }
}
export function setPendingJoin(token: string) {
  pending = token;
  try { sessionStorage.setItem(joinKey, token); } catch { /* Storage may be disabled. */ }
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
