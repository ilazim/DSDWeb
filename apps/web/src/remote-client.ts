// SPDX-License-Identifier: GPL-3.0-or-later
import {
  ClientConnection, createClientOffer, decodeInvite, decodeSignal, decodeSpectrum, encodePairOffer, openIdentity,
  type ClientOffer, type Identity, type Invite, type LockStateMessage, type RoleSummary, type SignalDescription, type SignalingAdapter,
} from '@dsdweb/remote';
import { create } from 'zustand';

export type RemotePhase = 'idle' | 'offered' | 'connecting' | 'connected' | 'closed';

export interface RemoteLive {
  status?: Record<string, any>;
  system?: Record<string, any>;
  calls: Record<string, any>[];
  events: Record<string, any>[];
  metrics?: Record<string, any>;
  quality?: Record<string, any>;
  spectrum?: Float32Array;
  spectrumSpanHz?: number;
}

interface RemoteView {
  phase: RemotePhase;
  error: string;
  invite?: Invite;
  offerCode: string;
  role?: RoleSummary;
  safetyNumber: string;
  live: RemoteLive;
  /** The control lock, for roles with control permissions. */
  lock?: LockStateMessage;
}

const savedKey = 'dsdweb.remote.receiver';
const eventLimit = 200;

export const useRemote = create<RemoteView>(() => ({ phase: 'idle', error: '', offerCode: '', safetyNumber: '', live: { calls: [], events: [] } }));

export interface SavedReceiver { host: string; label: string }

export function loadSavedReceiver(): SavedReceiver | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(savedKey) ?? 'null') as Partial<SavedReceiver> | null;
    return typeof value?.host === 'string' && typeof value.label === 'string' ? { host: value.host, label: value.label } : undefined;
  } catch { return undefined; }
}

export function forgetSavedReceiver() { try { localStorage.removeItem(savedKey); } catch { /* Storage may be disabled. */ } }

let offer: ClientOffer | undefined;
let target: { host: string; label: string; inviteId?: string } | undefined;
let connection: ClientConnection | undefined;
let name = 'Browser';

const fail = (error: unknown) => useRemote.setState({ phase: 'idle', error: error instanceof Error ? error.message : String(error) });

export async function checkInvite(text: string): Promise<Invite> {
  const invite = await decodeInvite(text);
  useRemote.setState({ invite, error: '' });
  return invite;
}

/** Creates the offer code for the invite (or for the saved receiver, for a device the host already knows). */
export async function createOffer(source: { invite: Invite } | { saved: SavedReceiver }, deviceName: string) {
  await resetConnection();
  name = deviceName.trim() || 'Browser';
  target = 'invite' in source
    ? { host: source.invite.host, label: source.invite.label, inviteId: source.invite.id }
    : { host: source.saved.host, label: source.saved.label };
  try {
    const identity = await openIdentity('device');
    offer = await createClientOffer();
    const code = await encodePairOffer(identity, { hostKey: target.host, name, inviteId: target.inviteId, offer: offer.offer });
    useRemote.setState({ phase: 'offered', offerCode: code, error: '', role: undefined, safetyNumber: '' });
  } catch (error) { await resetConnection(); fail(error); }
}

/** Opens the link with the host's answer and runs the signed handshake against the pinned host key. */
async function establish(pending: ClientOffer, answer: SignalDescription, pinned: { host: string; label: string }, remember: boolean) {
  const identity = await openIdentity('device');
  const link = await pending.complete(answer);
  const next = new ClientConnection({ link, identity, pinnedHostKey: pinned.host, name });
  connection = next;
  offer = undefined;
  next.onLive(({ topic, data }) => receiveLive(topic, data));
  next.onLock((state) => useRemote.setState({ lock: state }));
  next.onSpectrum((frame) => {
    if (frame.kind === 'spectrum') useRemote.setState(({ live }) => ({ live: { ...live, spectrum: decodeSpectrum(frame.bins), spectrumSpanHz: frame.spanHz } }));
  });
  next.onClose((reason) => {
    if (connection !== next) return;
    connection = undefined;
    useRemote.setState({ phase: 'closed', error: reason === 'closed' ? '' : 'The receiver closed the connection.' });
  });
  const session = await next.connect();
  if (remember) { try { localStorage.setItem(savedKey, JSON.stringify({ host: pinned.host, label: pinned.label })); } catch { /* Storage may be disabled. */ } }
  useRemote.setState({ phase: 'connected', lock: undefined, role: session.role, safetyNumber: session.safetyNumber, offerCode: '', error: '', live: { calls: [], events: [] } });
}

export async function completeWithAnswer(answerCode: string) {
  const pending = offer;
  const pinned = target;
  if (!pending || !pinned) return;
  useRemote.setState({ phase: 'connecting', error: '' });
  try {
    await establish(pending, await decodeSignal(answerCode), pinned, true);
  } catch (error) {
    await resetConnection();
    fail(error);
  }
}

/**
 * Internet mode: the offer goes to the host through the signaling adapter and the answer comes back the same way. The host key
 * is the one pinned from the invite link, so a signaling server that answers for someone else fails the handshake.
 */
export async function connectThrough(signaling: (identity: Identity) => SignalingAdapter | Promise<SignalingAdapter>, server: { host: string; label: string }, deviceName: string) {
  await resetConnection();
  name = deviceName.trim() || 'Browser';
  target = { host: server.host, label: server.label };
  useRemote.setState({ phase: 'connecting', error: '', offerCode: '', invite: undefined, role: undefined, safetyNumber: '' });
  try {
    const identity = await openIdentity('device');
    const pending = await createClientOffer();
    offer = pending;
    const answer = await (await signaling(identity)).offer(pending.offer);
    if (offer !== pending) { pending.cancel(); return; }
    await establish(pending, answer, target, false);
  } catch (error) {
    await resetConnection();
    fail(error);
  }
}

function receiveLive(topic: string, data: Record<string, any>) {
  useRemote.setState(({ live }) => {
    switch (topic) {
      case 'status': return { live: { ...live, status: data } };
      case 'system': return { live: { ...live, system: data.synctype < 0 && (live.system?.synctype ?? -1) >= 0 ? live.system : data } };
      case 'metrics': return { live: { ...live, metrics: data } };
      case 'quality': return { live: { ...live, quality: data } };
      case 'call': {
        const slots = new Map<number, Record<string, any>>(live.calls.map((call) => [call.slot, { ...call, state: 3 }]));
        for (const call of Array.isArray(data.slots) ? data.slots : []) if (call.state !== 1) slots.set(call.slot, call);
        return { live: { ...live, calls: [...slots.values()].sort((a, b) => a.slot - b.slot) } };
      }
      case 'event': {
        if (!data.row) return {};
        const key = (row: Record<string, any>) => `${row.ring}:${row.slot}:${row.push}`;
        const index = live.events.findIndex((row) => key(row) === key(data.row));
        const events = index === -1 ? [data.row, ...live.events].slice(0, eventLimit) : live.events.map((row, at) => at === index ? data.row : row);
        return { live: { ...live, events } };
      }
      default: return {};
    }
  });
}

export async function resetConnection() {
  offer?.cancel();
  offer = undefined;
  const old = connection;
  connection = undefined;
  old?.close();
}

export async function requestLock(action: 'request' | 'release' | 'takeover') {
  if (!connection) throw new Error('Not connected.');
  return connection.lock(action);
}

export async function disconnect() {
  await resetConnection();
  useRemote.setState({ phase: 'idle', error: '', offerCode: '', role: undefined, safetyNumber: '', live: { calls: [], events: [] } });
}

/** Sends a control request. The host decides; a refusal arrives as an error. */
export async function sendCommand(command: string, params?: Record<string, unknown>) {
  if (!connection) throw new Error('Not connected.');
  return connection.request(command, params);
}

if (typeof localStorage !== 'undefined') {
  try {
    // A hook for tests; it gives no more than the connected client can do through the screen, and the host enforces the role.
    if (localStorage.getItem('dsdweb.remote.debug') === '1') Object.assign(window, { dsdwebRemote: { lock: (action: 'request' | 'release' | 'takeover') => requestLock(action).then((status) => ({ ok: true, status }), (error: { code?: string }) => ({ ok: false, code: error.code })), request: (command: string, params?: Record<string, unknown>) => sendCommand(command, params).then((result) => ({ ok: true, result }), (error: { code?: string }) => ({ ok: false, code: error.code })) } });
  } catch { /* Storage may be disabled. */ }
}
