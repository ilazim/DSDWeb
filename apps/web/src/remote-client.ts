// SPDX-License-Identifier: GPL-3.0-or-later
import {
  ClientAudio, ClientConnection, constellationPoints, createClientOffer, createReceivePreferenceStore, decodeConstellation, decodeEye, decodeInvite, decodeSignal,
  defaultReceivePreferences, defaultReceiverId,
  decodeSpectrum, encodePairOffer, eyeSamples, internetRtcConfig, modeAllowsTopic, openIdentity, remoteEventKey, spectrumBins,
  type AudibleCall, type BandwidthMode, type ClientOffer, type Health, type Identity, type Invite, type LockStateMessage, type ReceivePreferences,
  type ReceivePreferenceKey, type ReceiveState, type Receivers, type ReceiverTarget, type RoleSummary, type SignalDescription, type SignalingAdapter, type Topic,
} from '@dsdweb/remote';
import { create } from 'zustand';
import { startClientRecording, type ClientRecording } from './client-recording';
import {
  defaultRules, evaluateAlerts, evaluateEventAlerts, normalizeRules,
  type Alert, type AlertRules,
} from './client-rules';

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
  spectrumCenterHz?: number;
  /** Latest explicit waterfall row, when a host sends rows as `waterfall` frames instead of spectrum frames. */
  waterfall?: Float32Array;
  constellation?: Float32Array;
  eye?: Float32Array;
  eyeSamplesPerSymbol?: number;
}

interface RemoteView {
  phase: RemotePhase;
  error: string;
  invite?: Invite;
  offerCode: string;
  role?: RoleSummary;
  safetyNumber: string;
  live: RemoteLive;
  mode: BandwidthMode;
  names: Record<number, string>;
  observedGroups: Record<number, string>;
  receive: { requested: ReceivePreferences; applied?: ReceiveState; pending: boolean; error: string };
  audio?: { volume: number; muted: boolean; state: string; hasTrack: boolean };
  playing: AudibleCall[];
  stats?: Awaited<ReturnType<ClientAudio['stats']>>;
  history: { items: Record<string, any>[]; next?: number; loading: boolean; error: string; loaded: boolean };
  recording: { active: boolean; bytes: number; saved: string; error: string };
  rules: AlertRules;
  alerts: { id: number; text: string }[];
  /** The control lock, for roles with control permissions. */
  lock?: LockStateMessage;
  health?: Health;
  receivers?: Receivers;
  switchingReceiver?: boolean;
  lastDecodeAt?: number;
}

const savedKey = 'dsdweb.remote.receiver';
const eventLimit = 200;

/** Drops every plot field, so switching mode or receiver can never resurrect the previous receiver's traces. */
const withoutPlots = (live: RemoteLive): RemoteLive => ({ ...live, spectrum: undefined, spectrumSpanHz: undefined,
  spectrumCenterHz: undefined, waterfall: undefined, constellation: undefined, eye: undefined, eyeSamplesPerSymbol: undefined });

const rulesKey = 'dsdweb.remote.alerts';
function emptyHistory(): RemoteView['history'] { return { items: [], loading: false, error: '', loaded: false }; }
function loadRules(): AlertRules {
  // Rules saved by older builds have no radios or keywords; normalizeRules defaults those and keeps the rest.
  try { return normalizeRules(JSON.parse(localStorage.getItem(rulesKey) ?? 'null')); }
  catch { return defaultRules(); }
}

export const useRemote = create<RemoteView>(() => ({ phase: 'idle', error: '', offerCode: '', safetyNumber: '', live: { calls: [], events: [] },
  mode: 'full', names: {}, observedGroups: {}, receive: { requested: defaultReceivePreferences, pending: false, error: '' }, playing: [], history: emptyHistory(),
  recording: { active: false, bytes: 0, saved: '', error: '' }, rules: loadRules(), alerts: [] }));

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
let preferencesIdentity: Omit<ReceivePreferenceKey, 'receiver'> | undefined;
const preferencesStore = createReceivePreferenceStore();
export const remoteConnection = () => connection;
let name = 'Browser';
let audio: ClientAudio | undefined;
let recording: ClientRecording | undefined;
let statsTimer: ReturnType<typeof setInterval> | undefined;
let alertId = 0;
const alerted = new Set<string>();
const alertedEvents = new Set<string>();
const savedMode = (): BandwidthMode => { try { const v = localStorage.getItem('dsdweb.remote.mode'); return v === 'low' || v === 'audio' || v === 'text' ? v : 'full'; } catch { return 'full'; } };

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
async function establish(pending: ClientOffer, answer: SignalDescription, pinned: { host: string; label: string }, remember: boolean, identity: Identity) {
  const scope = { device: identity.publicKey, host: pinned.host };
  const [link, savedPreferences] = await Promise.all([
    pending.complete(answer), preferencesStore.load({ ...scope, receiver: defaultReceiverId }),
  ]);
  const requested = savedPreferences ?? defaultReceivePreferences;
  const next = new ClientConnection({ link, identity, pinnedHostKey: pinned.host, name, mode: savedMode(), receivePreferences: requested });
  connection = next;
  preferencesIdentity = scope;
  offer = undefined;
  useRemote.setState({ lock: undefined, health: undefined, receivers: undefined, switchingReceiver: false, lastDecodeAt: undefined,
    live: { calls: [], events: [] }, mode: savedMode(), names: {}, observedGroups: {}, receive: { requested, pending: false, error: '' }, playing: [], history: emptyHistory(),
    recording: { active: false, bytes: 0, saved: '', error: '' }, alerts: [] });
  alerted.clear();
  alertedEvents.clear();
  next.onRole((role) => {
    if (connection !== next) return;
    useRemote.setState({ role, lock: undefined, names: {}, observedGroups: {}, live: { calls: [], events: [] } });
    if (!audio && role.permissions.includes('audio.listen') && useRemote.getState().phase === 'connected') startAudio(next);
  });
  let receiveRevision = -1;
  next.onReceiveState((state) => {
    if (connection !== next) return;
    const initial = receiveRevision < 0;
    receiveRevision = state.revision;
    useRemote.setState(({ receive }) => ({ receive: { ...receive, applied: state } }));
    if (initial) return;
    alerted.clear();
    alertedEvents.clear();
    audio?.clearPlaying();
    useRemote.setState((view) => ({ live: { ...view.live, calls: [], events: [] }, history: emptyHistory(), alerts: [], playing: [] }));
  });
  next.onEventRemove((key) => {
    if (connection !== next) return;
    useRemote.setState(({ live, history }) => ({
      live: { ...live, events: live.events.filter((row) => remoteEventKey(row) !== key) },
      history: { ...history, items: history.items.filter((row) => remoteEventKey(row) !== key) },
      alerts: [],
    }));
  });
  next.onHealth((health) => {
    if (connection !== next) return;
    useRemote.setState({ health, lastDecodeAt: health.lastDecodeAgoMs === undefined ? undefined : Date.now() - health.lastDecodeAgoMs });
  });
  next.onReceivers((receivers) => {
    if (connection !== next) return;
    const previous = useRemote.getState();
    const last = previous.receivers?.current ?? previous.health?.receiver.id;
    if (last && last !== receivers.current) {
      alerted.clear();
      alertedEvents.clear();
      audio?.clearPlaying();
      useRemote.setState({ receivers, live: withoutPlots({ calls: [], events: [] }), history: emptyHistory(), playing: [], observedGroups: {},
        lock: undefined, health: undefined, lastDecodeAt: undefined, receive: { ...previous.receive, pending: false } });
      if (!previous.switchingReceiver) {
        void preferencesStore.load({ ...scope, receiver: receivers.current }).then((stored) => {
          if (connection !== next || useRemote.getState().receivers?.current !== receivers.current) return;
          useRemote.setState(({ receive }) => ({ receive: { ...receive, requested: stored ?? defaultReceivePreferences, error: '' } }));
        });
      }
    } else useRemote.setState({ receivers });
  });
  next.onLive(({ topic, data }) => { if (connection === next) receiveLive(topic, data); });
  next.onLock((state) => useRemote.setState({ lock: state }));
  next.onSpectrum((frame) => {
    counts.spectrum++;
    // The host already limits plot frames to `live.spectrum` in full mode, and the transport drops
    // frames for a stale receiver selection; this keeps the store clean if either ever lets one through.
    const view = useRemote.getState();
    if (view.mode !== 'full' || !view.role?.permissions.includes('live.spectrum')) return;
    try {
      switch (frame.kind) {
        case 'spectrum':
          useRemote.setState(({ live }) => ({ live: { ...live, spectrum: decodeSpectrum(frame.bins).slice(0, spectrumBins),
            spectrumSpanHz: frame.spanHz, spectrumCenterHz: frame.centerHz } }));
          return;
        case 'waterfall':
          useRemote.setState(({ live }) => ({ live: { ...live, waterfall: decodeSpectrum(frame.bins).slice(0, spectrumBins),
            spectrumSpanHz: frame.spanHz ?? live.spectrumSpanHz, spectrumCenterHz: frame.centerHz ?? live.spectrumCenterHz } }));
          return;
        case 'constellation':
          useRemote.setState(({ live }) => ({ live: { ...live, constellation: decodeConstellation(frame.bins).slice(0, constellationPoints * 2) } }));
          return;
        case 'eye':
          useRemote.setState(({ live }) => ({ live: { ...live, eye: decodeEye(frame.bins).slice(0, eyeSamples),
            eyeSamplesPerSymbol: frame.samplesPerSymbol } }));
          return;
        default: return;
      }
    } catch { /* A malformed plot frame is dropped, never fatal to the connection. */ }
  });
  next.onNames((list) => {
    if (connection === next && useRemote.getState().mode !== 'audio') {
      useRemote.setState({ names: Object.fromEntries(list.map((entry) => [entry.id, entry.name])) });
    }
  });
  next.onClose((reason) => {
    if (connection !== next) return;
    endAudio();
    connection = undefined;
    useRemote.setState({ phase: 'closed', lock: undefined, health: undefined, receivers: undefined,
      error: reason === 'closed' ? '' : 'The receiver closed the connection.' });
  });
  const session = await next.connect();
  if (connection !== next) return;
  if (remember) { try { localStorage.setItem(savedKey, JSON.stringify({ host: pinned.host, label: pinned.label })); } catch { /* Storage may be disabled. */ } }
  useRemote.setState({ phase: 'connected', role: next.role ?? session.role, safetyNumber: remember ? session.safetyNumber : '', offerCode: '', error: '' });
  if (next.role?.permissions.includes('audio.listen')) startAudio(next);
}

function startAudio(session: ClientConnection) {
  const player = new ClientAudio(session);
  audio = player;
  useRemote.setState({ audio: { volume: player.volume, muted: player.muted, state: player.state, hasTrack: false } });
  player.onPlaying(({ calls }) => {
    if (audio === player) useRemote.setState(({ observedGroups }) => ({
      playing: calls, observedGroups: observeGroups(observedGroups, calls),
    }));
  });
  void player.resume().catch(() => undefined);
  let reportedAt = 0;
  const refresh = async () => {
    if (audio !== player) return;
    const stats = await player.stats().catch(() => undefined);
    if (audio !== player) return;
    if (stats?.active && Date.now() - reportedAt >= 2000) {
      reportedAt = Date.now();
      session.sendReport({ delayMs: stats.totalDelayMs, concealedPct: stats.totalSamples ? stats.concealedSamples / stats.totalSamples * 100 : 0 });
    }
    useRemote.setState((view) => ({ stats, audio: { volume: player.volume, muted: player.muted, state: player.state, hasTrack: player.hasTrack },
      recording: recording ? { ...view.recording, bytes: recording.bytes() } : view.recording }));
  };
  statsTimer = setInterval(() => { void refresh(); }, 500);
}

function endAudio() {
  clearInterval(statsTimer);
  statsTimer = undefined;
  void recording?.stop().catch(() => undefined);
  recording = undefined;
  audio?.close();
  audio = undefined;
  useRemote.setState({ audio: undefined, stats: undefined, playing: [] });
}

export function setVolume(volume: number) { if (audio) { audio.volume = volume; useRemote.setState((view) => ({ audio: view.audio && { ...view.audio, volume: audio!.volume } })); } }
export function setMuted(muted: boolean) { if (audio) { audio.muted = muted; useRemote.setState((view) => ({ audio: view.audio && { ...view.audio, muted } })); } }
export async function resumeAudio() { await audio?.resume(); useRemote.setState((view) => ({ audio: view.audio && { ...view.audio, state: audio?.state ?? view.audio.state } })); }

/** Asks the host to send less. The host applies it; the console only hides what will no longer arrive. */
export function setMode(mode: BandwidthMode) {
  if (!connection || useRemote.getState().mode === mode) return;
  connection.setMode(mode);
  if (mode === 'text') {
    if (recording) void stopRecording();
    audio?.clearPlaying();
  }
  if (mode === 'audio') { alerted.clear(); alertedEvents.clear(); }
  try { localStorage.setItem('dsdweb.remote.mode', mode); } catch { /* Storage may be disabled. */ }
  useRemote.setState({ mode, live: { calls: [], events: [] }, history: emptyHistory(),
    ...(mode === 'audio' && { alerts: [], names: {} }), ...(mode === 'text' && { playing: [] }) });
}

export async function applyReceivePreferences(requested: ReceivePreferences) {
  const current = connection;
  const scope = preferencesIdentity;
  const view = useRemote.getState();
  if (!current || !scope || view.receive.pending || view.switchingReceiver) return;
  const receiver = view.receivers?.current ?? view.health?.receiver.id ?? defaultReceiverId;
  useRemote.setState({ receive: { ...view.receive, pending: true, error: '' } });
  const stillCurrent = () => connection === current && (useRemote.getState().receivers?.current ?? useRemote.getState().health?.receiver.id ?? defaultReceiverId) === receiver;
  try {
    const applied = await current.setReceivePreferences(requested);
    const saved = preferencesStore.save({ ...scope, receiver }, requested);
    if (stillCurrent()) useRemote.setState(({ receive }) => ({ receive: {
      requested, applied: current.receiveState ?? receive.applied ?? applied, pending: false, error: '',
    } }));
    await saved;
  } catch (error) {
    if (stillCurrent()) useRemote.setState(({ receive }) => ({ receive: {
      ...receive, pending: false, error: error instanceof Error ? error.message : 'Could not apply receive preferences.',
    } }));
  }
}

export function setRules(incoming: AlertRules) {
  const rules = normalizeRules(incoming);
  try { localStorage.setItem(rulesKey, JSON.stringify(rules)); } catch { /* Storage may be disabled. */ }
  useRemote.setState({ rules });
}

/** Must run from a click: browsers only show the permission prompt for a user gesture. */
export async function enableNotifications() {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission === 'default' ? Notification.requestPermission() : Notification.permission;
}

function formatAlert(alert: Alert): string {
  switch (alert.reason) {
    case 'emergency': return `Emergency: ${alert.label}`;
    case 'talkgroup': return `Talkgroup call: ${alert.label}`;
    case 'radio': return `Radio ${alert.radioId ?? alert.label}${alert.keyword ? ` keyword "${alert.keyword}"` : ''}: ${alert.label}`;
    case 'keyword': return `${alert.radioId ? `Radio ${alert.radioId} ` : ''}Keyword "${alert.keyword}": ${alert.label}`;
  }
}

function raise(text: string) {
  useRemote.setState((view) => ({ alerts: [{ id: ++alertId, text }, ...view.alerts].slice(0, 20) }));
  const context = audio?.context;
  if (context && context.state === 'running') {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0.15;
    oscillator.frequency.value = 880;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.25);
  }
  try { if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification('DSDWeb', { body: text, tag: 'dsdweb-alert' }); } catch { /* Not allowed here. */ }
}

export async function startRecording() {
  const view = useRemote.getState();
  if (!audio || !view.role?.permissions.includes('audio.record')) {
    useRemote.setState({ recording: { ...view.recording, error: 'Your role cannot record audio.' } });
    return;
  }
  try {
    recording = startClientRecording(audio, true, () => useRemote.setState((v) => ({ recording: { ...v.recording, error: 'Recording stopped: the size limit was reached.' } })));
    useRemote.setState({ recording: { active: true, bytes: 0, saved: '', error: '' } });
  } catch (error) { useRemote.setState({ recording: { active: false, bytes: 0, saved: '', error: error instanceof Error ? error.message : String(error) } }); }
}

export async function stopRecording() {
  const current = recording;
  recording = undefined;
  if (!current) return;
  try {
    const saved = await current.stop();
    useRemote.setState({ recording: { active: false, bytes: 0, saved, error: saved ? '' : 'Nothing was recorded.' } });
  } catch (error) { useRemote.setState({ recording: { active: false, bytes: 0, saved: '', error: error instanceof Error ? error.message : String(error) } }); }
}

/** One page of past events. The host refuses a role without history.events, whatever the console shows. History never raises alerts. */
export async function loadHistory(more = false) {
  const current = connection;
  if (!current) return;
  const revision = current.receiveState?.revision;
  const { mode } = useRemote.getState();
  const stillCurrent = () => connection === current && current.receiveState?.revision === revision && useRemote.getState().mode === mode;
  const { history } = useRemote.getState();
  if (history.loading) return;
  useRemote.setState({ history: { ...history, loading: true, error: '' } });
  try {
    const page = await current.history('events', { limit: 50, ...(more && history.next !== undefined ? { before: history.next } : {}) });
    if (!stillCurrent()) return;
    useRemote.setState((view) => ({ history: { items: more ? [...view.history.items, ...page.items] : page.items, next: page.next, loading: false, error: '', loaded: true } }));
  } catch (error) {
    if (!stillCurrent()) return;
    useRemote.setState((view) => ({ history: { ...view.history, loading: false, error: error instanceof Error ? error.message : String(error) } }));
  }
}

export async function completeWithAnswer(answerCode: string) {
  const pending = offer;
  const pinned = target;
  if (!pending || !pinned) return;
  useRemote.setState({ phase: 'connecting', error: '' });
  try {
    await establish(pending, await decodeSignal(answerCode), pinned, true, await openIdentity('device'));
  } catch (error) {
    await resetConnection();
    fail(error);
  }
}

/**
 * Internet mode: the offer goes to the host through the signaling adapter and the answer comes back the same way. The host key
 * is the one pinned from the invite link, so a signaling server that answers for someone else fails the handshake.
 */
export async function connectThrough(signaling: (identity: Identity) => SignalingAdapter | Promise<SignalingAdapter>, server: { host: string; label: string }, deviceName: string, identityName = 'device') {
  await resetConnection();
  name = deviceName.trim() || 'Browser';
  target = { host: server.host, label: server.label };
  useRemote.setState({ phase: 'connecting', error: '', offerCode: '', invite: undefined, role: undefined, safetyNumber: '' });
  try {
    const identity = await openIdentity(identityName);
    const pending = await createClientOffer({ rtcConfig: internetRtcConfig });
    offer = pending;
    const answer = await (await signaling(identity)).offer(pending.offer);
    if (offer !== pending) { pending.cancel(); return false; }
    await establish(pending, answer, target, false, identity);
    return true;
  } catch (error) {
    await resetConnection();
    fail(error);
    return false;
  }
}

const counts = { live: 0, spectrum: 0 };

function observeGroups(previous: Record<number, string>, calls: readonly { kind?: unknown; tg_id?: number; tg_text?: string }[]) {
  const groups = new Map(Object.entries(previous));
  for (const call of calls) {
    if ((call.kind !== 2 && call.kind !== 'group') || call.tg_id === undefined
      || !Number.isInteger(call.tg_id) || call.tg_id < 0 || call.tg_id > 0xffffff) continue;
    const id = String(call.tg_id);
    const label = call.tg_text || groups.get(id) || '';
    groups.delete(id);
    groups.set(id, label);
  }
  return Object.fromEntries([...groups].slice(-1000));
}

function receiveLive(topic: Topic, data: Record<string, any>) {
  counts.live++;
  if (!modeAllowsTopic(useRemote.getState().mode, topic)) return;
  const current = connection;
  const revision = current?.receiveState?.revision;
  const currentAlerts = () => current === connection && revision === current?.receiveState?.revision
    && modeAllowsTopic(useRemote.getState().mode, topic);
  useRemote.setState(({ live, observedGroups }) => {
    switch (topic) {
      case 'status': return { live: { ...live, status: data } };
      case 'system': return { live: { ...live, system: data.synctype < 0 && (live.system?.synctype ?? -1) >= 0 ? live.system : data } };
      case 'metrics': return { live: { ...live, metrics: data } };
      case 'quality': return { live: { ...live, quality: data } };
      case 'call': {
        if (!Array.isArray(data.slots)) return {};
        // Only frames the host filtered for this role arrive here, so a watched radio or keyword the role
        // cannot see (an audio-only role gets no src_id) simply never matches. A seq of 0 is the snapshot
        // replayed on connect or receiver switch: record those calls as seen, but do not alert for them.
        const replay = data.seq === 0;
        queueMicrotask(() => {
          if (!currentAlerts()) return;
          const { rules, names } = useRemote.getState();
          for (const alert of evaluateAlerts(rules, data.slots, alerted, new Map(Object.entries(names).map(([id, text]) => [Number(id), text])), { replay })) {
            raise(formatAlert(alert));
          }
        });
        const calls = (data.slots as Record<string, any>[]).filter((call) => call.state !== 1);
        return { live: { ...live, calls }, observedGroups: observeGroups(observedGroups, calls) };
      }
      case 'event': {
        if (!data.row) return {};
        // Live events only: history pages take the loadHistory path and never reach evaluation, and a
        // seq of 0 marks a replayed row, which is recorded for deduplication but must not alert.
        const replay = data.seq === 0;
        queueMicrotask(() => {
          if (!currentAlerts()) return;
          const { rules } = useRemote.getState();
          for (const alert of evaluateEventAlerts(rules, [data.row], alertedEvents, { replay })) raise(formatAlert(alert));
        });
        const key = remoteEventKey(data.row);
        const index = key ? live.events.findIndex((row) => remoteEventKey(row) === key) : -1;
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
  preferencesIdentity = undefined;
  if (old) endAudio();
  old?.close();
}

export async function requestLock(action: 'request' | 'release' | 'takeover', target?: ReceiverTarget) {
  if (!connection) throw new Error('Not connected.');
  return connection.lock(action, undefined, target);
}

export async function chooseReceiver(id: string) {
  const current = connection;
  const scope = preferencesIdentity;
  if (!current || !scope) throw new Error('Not connected.');
  const previous = useRemote.getState();
  if (previous.receive.pending || previous.switchingReceiver || id === previous.receivers?.current) return;
  useRemote.setState({ switchingReceiver: true });
  try {
    const requested = await preferencesStore.load({ ...scope, receiver: id }) ?? defaultReceivePreferences;
    if (connection !== current) return;
    await current.chooseReceiver(id, undefined, requested);
    if (connection === current && useRemote.getState().receivers?.current === id) {
      useRemote.setState(({ receive }) => ({ receive: { ...receive, requested, pending: false, error: '' } }));
    }
  }
  finally { if (connection === current) useRemote.setState({ switchingReceiver: false }); }
}

export async function disconnect() {
  await resetConnection();
  useRemote.setState({ phase: 'idle', error: '', offerCode: '', role: undefined, safetyNumber: '', live: { calls: [], events: [] }, names: {}, observedGroups: {}, history: emptyHistory(),
    lock: undefined, health: undefined, receivers: undefined, switchingReceiver: false, lastDecodeAt: undefined });
}

/** Sends a control request. The host decides; a refusal arrives as an error. */
export async function sendCommand(command: string, params?: Record<string, unknown>, target?: ReceiverTarget) {
  if (!connection) throw new Error('Not connected.');
  const { health, receivers } = useRemote.getState();
  const receiver = health && { receiver: health.receiver.id, selection: receivers?.selection ?? 0 };
  return connection.request(command, params, 45_000, target ?? receiver);
}

/** Read-only probes for the e2e hook module (`e2e-hooks.ts`), which exists only in the Playwright build. */
export const testProbes = {
  level: () => audio?.level() ?? 0,
  counts: () => ({ ...counts }),
  record: () => startRecording().then(() => useRemote.getState().recording),
};
