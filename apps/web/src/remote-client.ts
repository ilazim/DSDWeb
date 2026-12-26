// SPDX-License-Identifier: GPL-3.0-or-later
import {
  ClientAudio, ClientConnection, constellationPoints, createClientOffer, createReceivePreferenceStore, decodeConstellation, decodeEye,
  defaultReceivePreferences, defaultReceiverId,
  decodeSpectrum, eyeSamples, internetRtcConfig, lanPairingEndpoint, modeAllowsTopic, openIdentity, RemoteError, remoteEventKey, spectrumBins,
  type AudibleCall, type BandwidthMode, type ClientOffer, type Health, type Identity, type LockStateMessage, type ReceivePreferences,
  type ReceivePreferenceKey, type ReceiveState, type Receivers, type ReceiverTarget, type RoleSummary, type SignalingAdapter, type Topic,
} from '@dsdweb/remote';
import { create } from 'zustand';
import { startClientRecording, type ClientRecording } from './client-recording';
import {
  defaultRules, evaluateAlerts, evaluateEventAlerts, normalizeRules,
  type Alert, type AlertRules,
} from './client-rules';
import { encryptionCounts, type EncryptionCounts } from './encryption';
import { clearPendingJoin } from './remote-internet';

export type RemotePhase = 'idle' | 'connecting' | 'reconnecting' | 'connected' | 'closed';

export interface RemoteLive {
  status?: Record<string, any>;
  system?: Record<string, any>;
  calls: Record<string, any>[];
  /** From the host's `call` frame: encrypted calls on the air in this client's scope. Counts only, no identity. */
  encryption?: EncryptionCounts;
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
  checkingPeer?: boolean;
  retry?: { label: string; attempt: number; total: number; state: 'quick' | 'waiting' | 'offline' | 'trying'; detail?: string };
  role?: RoleSummary;
  live: RemoteLive;
  mode: BandwidthMode;
  names: Record<number, string>;
  observedGroups: Record<number, string>;
  receive: { requested: ReceivePreferences; applied?: ReceiveState; pending: boolean; error: string };
  audio?: { volume: number; muted: boolean; state: string; hasTrack: boolean };
  playing: AudibleCall[];
  /** Encrypted calls with a key applied that the host says are audible without naming them (no Encryption metadata). */
  playingEncrypted: number;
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

export const useRemote = create<RemoteView>(() => ({ phase: 'idle', error: '', live: { calls: [], events: [] },
  mode: 'full', names: {}, observedGroups: {}, receive: { requested: defaultReceivePreferences, pending: false, error: '' }, playing: [], playingEncrypted: 0, history: emptyHistory(),
  recording: { active: false, bytes: 0, saved: '', error: '' }, rules: loadRules(), alerts: [] }));

export interface SavedReceiver { host: string; label: string; endpoint?: string }
export type ReconnectTarget = `lan:${string}` | `invite:${string}` | `receiver:${string}`;
const reconnectKey = 'dsdweb.remote.reconnect';
const retryKey = 'dsdweb.remote.retry';
const retryDelays = [1000, 4000, 12_000, 24_000];
const waitingDelay = 60_000;
const wakeDelay = 30_000;
const mailboxDelay = 40_000;
const maxTimerDelay = 2_147_483_647;
const peerFailureDetail = 'The receiver answered, but the WebRTC connection failed.';
const reconnectWindowEvents = ['online', 'offline', 'pageshow'] as const;
const reconnectDocumentEvents = ['visibilitychange', 'resume'] as const;

export function loadReconnectTarget(): ReconnectTarget | undefined {
  try {
    const value = localStorage.getItem(reconnectKey);
    if (value?.startsWith('lan:') || value?.startsWith('invite:') || value?.startsWith('receiver:')) return value as ReconnectTarget;
  } catch { /* Storage may be disabled. */ }
}

function rememberReconnectTarget(target?: ReconnectTarget) {
  try {
    if (target) localStorage.setItem(reconnectKey, target);
    else localStorage.removeItem(reconnectKey);
  } catch { /* Storage may be disabled. */ }
}

interface RetrySchedule { attempt: number; at: number; wakeAt: number }

function savedRetry(target: ReconnectTarget): RetrySchedule | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(retryKey) ?? 'null');
    if (saved?.target === target && Number.isInteger(saved.attempt) && saved.attempt >= 0 && saved.attempt <= retryDelays.length
      && Number.isFinite(saved.at) && Number.isFinite(saved.wakeAt)) return saved;
  } catch { /* Storage may be disabled. */ }
}

function rememberRetry(target?: ReconnectTarget, schedule?: RetrySchedule) {
  try {
    if (target && schedule) localStorage.setItem(retryKey, JSON.stringify({ target, ...schedule }));
    else localStorage.removeItem(retryKey);
  } catch { /* Storage may be disabled. */ }
}

export function loadSavedReceiver(): SavedReceiver | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(savedKey) ?? 'null') as Partial<SavedReceiver> | null;
    return typeof value?.host === 'string' && typeof value.label === 'string' ? { host: value.host, label: value.label,
      ...(typeof value.endpoint === 'string' && { endpoint: lanPairingEndpoint(value.endpoint) }) } : undefined;
  } catch { return undefined; }
}

export function forgetSavedReceiver() {
  const server = loadSavedReceiver();
  if (server) stopRememberedConnection(`lan:${server.host}`);
  try { localStorage.removeItem(savedKey); } catch { /* Storage may be disabled. */ }
}

type Signaling = (identity: Identity) => SignalingAdapter | Promise<SignalingAdapter>;
export interface ReceiverRoute {
  signaling: Signaling;
  lan?: boolean;
  relay?: (signal: AbortSignal) => Promise<RTCIceServer | undefined>;
  /** Relay has no use unless the preceding hosted direct route reached ICE. */
  afterIceFailure?: boolean;
}
export interface ReconnectAccess {
  target: ReconnectTarget;
  signaling?: Signaling;
  relay?: (signal: AbortSignal) => Promise<RTCIceServer | undefined>;
  expiresAt?: number;
  onConnected?: () => void | Promise<void>;
  receiverRoutes?: () => { routes: ReceiverRoute[]; release(): void };
}
interface ConnectionOptions {
  identityName?: string;
  access?: ReconnectAccess;
  resume?: boolean;
  needsAdmission?: boolean;
}
interface ConnectionRun {
  abort: AbortController;
  server: SavedReceiver;
  name: string;
  identityName: string;
  access?: ReconnectAccess;
  readyToRetry: boolean;
  schedule?: RetrySchedule;
  timer?: ReturnType<typeof setTimeout>;
  expiryTimer?: ReturnType<typeof setTimeout>;
  wake?: (event?: Event) => void;
  attempt: number;
}

let run: ConnectionRun | undefined;
let pageLeaving = false;
let offer: ClientOffer | undefined;
let connection: ClientConnection | undefined;
let stopWatching: (() => void) | undefined;
let preferencesIdentity: Omit<ReceivePreferenceKey, 'receiver'> | undefined;
const preferencesStore = createReceivePreferenceStore();
export const remoteConnection = () => connection;
let playback: { volume: number; muted: boolean } | undefined;
let audio: ClientAudio | undefined;
let recording: ClientRecording | undefined;
let statsTimer: ReturnType<typeof setInterval> | undefined;
let alertId = 0;
const alerted = new Set<string>();
const alertedEvents = new Set<string>();
const savedMode = (): BandwidthMode => { try { const v = localStorage.getItem('dsdweb.remote.mode'); return v === 'low' || v === 'audio' || v === 'text' ? v : 'full'; } catch { return 'full'; } };

/** Opens the link with the host's answer and runs the signed handshake against the pinned host key. */
async function establish(link: Awaited<ReturnType<ClientOffer['complete']>>, current: ConnectionRun, identity: Identity) {
  const { server, abort, name } = current;
  const scope = { device: identity.publicKey, host: server.host };
  const savedPreferences = await preferencesStore.load({ ...scope, receiver: defaultReceiverId });
  abort.signal.throwIfAborted();
  assertAccess(current);
  abort.signal.throwIfAborted();
  useRemote.setState({ checkingPeer: false });
  const requested = savedPreferences ?? defaultReceivePreferences;
  const next = new ClientConnection({ link, identity, pinnedHostKey: server.host, name, mode: savedMode(), receivePreferences: requested });
  connection = next;
  preferencesIdentity = scope;
  offer = undefined;
  useRemote.setState({ lock: undefined, health: undefined, receivers: undefined, switchingReceiver: false, lastDecodeAt: undefined,
    live: { calls: [], events: [] }, mode: savedMode(), names: {}, observedGroups: {}, receive: { requested, pending: false, error: '' }, playing: [], playingEncrypted: 0, history: emptyHistory(),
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
    useRemote.setState((view) => ({ live: { ...view.live, calls: [], events: [] }, history: emptyHistory(), alerts: [], playing: [], playingEncrypted: 0 }));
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
      useRemote.setState({ receivers, live: withoutPlots({ calls: [], events: [] }), history: emptyHistory(), playing: [], playingEncrypted: 0, observedGroups: {},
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
  next.onLock((state) => { if (connection === next) useRemote.setState({ lock: state }); });
  next.onSpectrum((frame) => {
    if (connection !== next) return;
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
  let ended: RemoteError | undefined;
  let established = false;
  next.onClose((_reason, error) => {
    ended = error;
    if (established && connection === next) connectionEnded(current, error);
  });
  const session = await next.connect();
  abort.signal.throwIfAborted();
  assertAccess(current);
  if (ended) throw ended;
  await current.access?.onConnected?.();
  abort.signal.throwIfAborted();
  assertAccess(current);
  if (ended) throw ended;
  if (server.endpoint && !current.access?.target.startsWith('receiver:')) {
    try { localStorage.setItem(savedKey, JSON.stringify(server)); } catch { /* Storage may be disabled. */ }
  }
  if (current.access) rememberReconnectTarget(current.access.target);
  established = true;
  stopWatching = watchConnection(next, current);
  useRemote.setState({ phase: 'connected', role: next.role ?? session.role, error: '', retry: undefined });
  if (next.role?.permissions.includes('audio.listen')) startAudio(next);
}

function startAudio(session: ClientConnection) {
  const player = new ClientAudio(session);
  if (playback) {
    player.volume = playback.volume;
    player.muted = playback.muted;
  }
  audio = player;
  useRemote.setState({ audio: { volume: player.volume, muted: player.muted, state: player.state, hasTrack: false } });
  player.onPlaying(({ calls, encrypted = 0 }) => {
    if (audio === player) useRemote.setState(({ observedGroups }) => ({
      playing: calls, playingEncrypted: encrypted, observedGroups: observeGroups(observedGroups, calls),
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
  if (audio) playback = { volume: audio.volume, muted: audio.muted };
  audio?.close();
  audio = undefined;
  useRemote.setState({ audio: undefined, stats: undefined, playing: [], playingEncrypted: 0 });
}

export function setVolume(volume: number) { if (audio) { audio.volume = volume; useRemote.setState((view) => ({ audio: view.audio && { ...view.audio, volume: audio!.volume } })); } }
export function setMuted(muted: boolean) { if (audio) { audio.muted = muted; useRemote.setState((view) => ({ audio: view.audio && { ...view.audio, muted } })); } }
export async function resumeAudio() {
  const player = audio;
  await player?.resume();
  if (player && audio === player) useRemote.setState((view) => ({ audio: view.audio && { ...view.audio, state: player.state } }));
}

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
    ...(mode === 'audio' && { alerts: [], names: {} }), ...(mode === 'text' && { playing: [], playingEncrypted: 0 }) });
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
  const session = connection;
  const current = recording;
  recording = undefined;
  if (!current) return;
  try {
    const saved = await current.stop();
    if (connection === session) useRemote.setState({ recording: { active: false, bytes: 0, saved, error: saved ? '' : 'Nothing was recorded.' } });
  } catch (error) {
    if (connection === session) useRemote.setState({ recording: { active: false, bytes: 0, saved: '', error: error instanceof Error ? error.message : String(error) } });
  }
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

/**
 * The offer goes to the host through the signaling adapter and the answer comes back the same way. The host key
 * is the one pinned from the invite link, so a signaling server that answers for someone else fails the handshake.
 */
export function connectThrough(signaling: Signaling | undefined, server: SavedReceiver, deviceName: string,
  { identityName = 'device', access, resume, needsAdmission }: ConnectionOptions = {}) {
  if (pageLeaving || (resume && (run || !access || loadReconnectTarget() !== access.target))) return Promise.resolve(false);
  stopRun();
  if (!resume) {
    rememberRetry();
    rememberReconnectTarget(needsAdmission ? undefined : access?.target);
  }
  const saved = resume && access ? savedRetry(access.target) : undefined;
  const current: ConnectionRun = { abort: new AbortController(), server, name: deviceName.trim() || 'Browser', identityName, access,
    attempt: saved?.attempt ?? 0, readyToRetry: !needsAdmission };
  run = current;
  // An absolute access deadline applies even to a parked client or an in-flight offer.
  scheduleAccessExpiry(current);
  if (resume || (access && isInternetOffline(current))) {
    waitToReconnect(current, saved ?? nextRetry(current));
    return Promise.resolve(false);
  }
  useRemote.setState({ phase: 'connecting', error: '', retry: undefined });
  return attemptConnection(current, signaling);
}

function assertAccess(current: ConnectionRun) {
  const expires = current.access?.expiresAt;
  if (expires !== undefined && (!Number.isFinite(expires) || expires <= Date.now())) {
    throw new RemoteError('denied', 'Invite access has expired. Ask the owner for a new invite.');
  }
}

function scheduleAccessExpiry(current: ConnectionRun) {
  const expires = current.access?.expiresAt;
  if (expires === undefined) return;
  const check = () => {
    if (run !== current) return;
    try { assertAccess(current); }
    catch (error) { connectionEnded(current, error); return; }
    scheduleAccessExpiry(current);
  };
  current.expiryTimer = setTimeout(check, Math.min(maxTimerDelay, Math.max(0, expires - Date.now())));
}

async function attemptConnection(current: ConnectionRun, signaling?: Signaling) {
  const { signal } = current.abort;
  let receiverRoutes: ReturnType<NonNullable<ReconnectAccess['receiverRoutes']>> | undefined;
  try {
    receiverRoutes = current.access?.receiverRoutes?.();
    assertAccess(current);
    const identity = await openIdentity(current.identityName);
    signal.throwIfAborted();
    const routes = receiverRoutes?.routes ?? (signaling ? [{ signaling, lan: Boolean(current.server.endpoint), relay: current.access?.relay }] : []);
    let lastError: unknown = new RemoteError('denied', 'No signaling route is available in this build.');
    let iceFailure = false;
    for (const route of routes) {
      if (route.afterIceFailure && !iceFailure) continue;
      let stage: 'prepare' | 'signal' | 'ice' = 'prepare';
      let link: Awaited<ReturnType<ClientOffer['complete']>>;
      try {
        const adapter = await route.signaling(identity);
        const relayServer = route.lan ? undefined : await route.relay?.(signal);
        if (route.afterIceFailure && !relayServer) continue;
        signal.throwIfAborted();
        assertAccess(current);
        const pending = await createClientOffer({ rtcConfig: route.lan ? undefined : internetRtcConfig, relayServer,
          ...(receiverRoutes && { timeoutMs: 8000 }) });
        if (signal.aborted) { pending.cancel(); return false; }
        offer = pending;
        stage = 'signal';
        const answer = await adapter.offer(pending.offer, AbortSignal.any([signal, AbortSignal.timeout(receiverRoutes && route.lan ? 6000 : 42_000)]));
        signal.throwIfAborted();
        assertAccess(current);
        if (!receiverRoutes) current.readyToRetry = true;
        stage = 'ice';
        if (!route.lan && (receiverRoutes || current.access?.target.startsWith('invite:'))) useRemote.setState({ checkingPeer: true });
        link = await pending.complete(answer);
      } catch (error) {
        signal.throwIfAborted();
        if (!receiverRoutes || stage === 'prepare' || !routeFailure(error)) throw error;
        lastError = stage === 'ice' && !route.lan && error instanceof RemoteError
          ? new RemoteError(error.code, peerFailureDetail) : error;
        iceFailure = stage === 'ice';
        offer?.cancel();
        offer = undefined;
        useRemote.setState({ checkingPeer: false });
        continue;
      }
      // Only failures before the pinned handshake can switch routes.
      await establish(link, current, identity);
      current.readyToRetry = true;
      return true;
    }
    throw lastError;
  } catch (error) {
    if (run === current) connectionEnded(current, error);
    return false;
  } finally { receiverRoutes?.release(); }
}

function routeFailure(error: unknown) {
  return (error instanceof RemoteError && (error.code === 'timeout' || error.code === 'closed'))
    || (error instanceof DOMException && error.name === 'TimeoutError');
}

function isInternetOffline(current: ConnectionRun) {
  // A LAN bridge can still be usable when the browser reports no internet connection.
  return !current.server.endpoint && navigator.onLine === false;
}

function nextRetry(current: ConnectionRun, minimumDelay = 0): RetrySchedule {
  const now = Date.now();
  const quickDelay = retryDelays[current.attempt];
  return { attempt: current.attempt, at: now + Math.max(minimumDelay, quickDelay ?? waitingDelay),
    wakeAt: now + Math.max(minimumDelay, quickDelay ?? wakeDelay) };
}

function waitToReconnect(current: ConnectionRun, schedule: RetrySchedule, detail?: string) {
  if (!current.access || run !== current) return;
  const access = current.access;
  // Only a still-intended receiver may publish retry state that a reload can restore.
  if (loadReconnectTarget() === access.target) rememberRetry(access.target, schedule);
  const quick = current.attempt < retryDelays.length;
  const retry = { label: current.server.label, attempt: current.attempt + 1, total: retryDelays.length, detail };
  const show = (state: NonNullable<RemoteView['retry']>['state']) => {
    useRemote.setState({ phase: 'reconnecting', error: '', retry: { ...retry, state } });
  };
  let due = schedule.at;
  const wake = (event?: Event) => {
    if (run !== current || current.wake !== wake || (event?.type === 'visibilitychange' && document.hidden)) return;
    clearTimeout(current.timer);
    try { assertAccess(current); }
    catch (error) { connectionEnded(current, error); return; }
    const now = Date.now();
    const offline = isInternetOffline(current);
    // Wake events can shorten the long wait, but cannot bypass the rate limit or an occupied mailbox.
    if (event && event.type !== 'offline' && !offline && due > schedule.wakeAt) {
      due = schedule.wakeAt;
      if (loadReconnectTarget() === access.target) rememberRetry(access.target, { ...schedule, at: due });
    }
    if (offline || due > now) {
      show(offline ? 'offline' : quick ? 'quick' : 'waiting');
      if (!offline) current.timer = setTimeout(wake, Math.min(maxTimerDelay, due - now));
      return;
    }
    cancelReconnectTimer(current);
    if (quick) current.attempt++;
    // Reloading while an offer is in flight must not reset a slow retry to the initial burst.
    current.schedule = nextRetry(current);
    if (loadReconnectTarget() === access.target) rememberRetry(access.target, current.schedule);
    show(quick ? 'quick' : 'trying');
    void attemptConnection(current, access.signaling);
  };
  current.wake = wake;
  for (const event of reconnectWindowEvents) window.addEventListener(event, wake);
  for (const event of reconnectDocumentEvents) document.addEventListener(event, wake);
  wake();
}

function connectionEnded(current: ConnectionRun, error: unknown) {
  if (run !== current) return;
  const { phase, checkingPeer } = useRemote.getState();
  const transient = (error instanceof RemoteError && ['closed', 'timeout', 'busy'].includes(error.code))
    || (error instanceof DOMException && error.name === 'TimeoutError');
  if (current.access && current.readyToRetry && transient) {
    try {
      assertAccess(current);
      clearConnection();
      // An unanswered hosted offer occupies its grant's mailbox for 40 s, including across reloads.
      waitToReconnect(current, nextRetry(current, error instanceof RemoteError && error.code === 'busy' ? mailboxDelay : 0),
        checkingPeer ? peerFailureDetail : undefined);
      return;
    } catch (expired) { error = expired; }
  }
  const detail = error instanceof Error ? error.message : 'Could not connect to the receiver.';
  finishConnection(current, detail, phase === 'connecting' ? 'idle' : 'closed');
}

function finishConnection(current: ConnectionRun, detail: string, phase: RemotePhase = 'closed') {
  stopRememberedConnection(current.access?.target);
  useRemote.setState({ phase, error: detail });
}

/** An ICE failure can be immediate; a disconnected ICE state or a suspended tab needs a fresh liveness check. */
function watchConnection(next: ClientConnection, current: ConnectionRun) {
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let confirmed = false;
  let lastProbeAt = 0;
  // A late timer or WebRTC event from the old peer must not close a reconnect for the same invite.
  const lost = () => {
    if (connection === next) connectionEnded(current, new RemoteError('closed', 'Connection lost.'));
  };
  const probe = () => {
    if (connection !== next) return;
    clearTimeout(heartbeat);
    try { assertAccess(current); }
    catch (error) { connectionEnded(current, error); return; }
    try {
      lastProbeAt = Date.now();
      heartbeat = setTimeout(() => {
        // A suspended page can deliver timers before newly queued WebRTC events on wake.
        if (Date.now() - lastProbeAt > 10_000 && !document.hidden) probe();
        else lost();
      }, 7000);
      next.ping(() => {
        if (connection !== next) return;
        if (confirmed && current.attempt) {
          current.attempt = 0;
          current.schedule = undefined;
          if (loadReconnectTarget() === current.access?.target) rememberRetry();
        }
        confirmed = true;
        clearTimeout(heartbeat);
        heartbeat = setTimeout(probe, 5000);
      });
    } catch { lost(); }
  };
  const peer = next.peer;
  const stateChanged = () => {
    if (peer?.connectionState === 'failed' || peer?.connectionState === 'closed') lost();
    else if (peer?.connectionState === 'disconnected') probe();
  };
  const visible = () => { if (!document.hidden) probe(); };
  peer?.addEventListener('connectionstatechange', stateChanged);
  window.addEventListener('online', probe);
  document.addEventListener('visibilitychange', visible);
  document.addEventListener('resume', probe);
  heartbeat = setTimeout(probe, 5000);
  return () => {
    clearTimeout(heartbeat);
    peer?.removeEventListener('connectionstatechange', stateChanged);
    window.removeEventListener('online', probe);
    document.removeEventListener('visibilitychange', visible);
    document.removeEventListener('resume', probe);
  };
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
        return { live: { ...live, calls, encryption: encryptionCounts(data) }, observedGroups: observeGroups(observedGroups, calls) };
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

function clearConnection() {
  stopWatching?.();
  stopWatching = undefined;
  offer?.cancel();
  offer = undefined;
  const old = connection;
  connection = undefined;
  preferencesIdentity = undefined;
  if (old) endAudio();
  old?.close();
  useRemote.setState({ checkingPeer: false, role: undefined, live: { calls: [], events: [] }, names: {}, observedGroups: {}, history: emptyHistory(),
    lock: undefined, health: undefined, receivers: undefined, switchingReceiver: false, lastDecodeAt: undefined, alerts: [],
    receive: { requested: defaultReceivePreferences, pending: false, error: '' }, recording: { active: false, bytes: 0, saved: '', error: '' } });
}

function stopRun() {
  const old = run;
  run = undefined;
  if (old) {
    cancelReconnectTimer(old);
    clearTimeout(old.expiryTimer);
  }
  old?.abort.abort();
  clearConnection();
}

function cancelReconnectTimer(current: ConnectionRun) {
  clearTimeout(current.timer);
  const wake = current.wake;
  if (!wake) return;
  for (const event of reconnectWindowEvents) window.removeEventListener(event, wake);
  for (const event of reconnectDocumentEvents) document.removeEventListener(event, wake);
  current.wake = undefined;
}

export function stopRememberedConnection(target?: ReconnectTarget) {
  if (!target || loadReconnectTarget() === target) {
    rememberRetry();
    rememberReconnectTarget();
  }
  if (!target || run?.access?.target === target) {
    stopRun();
    useRemote.setState({ phase: 'idle', error: '', retry: undefined });
  }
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

export function disconnect() { clearPendingJoin(); stopRememberedConnection(); }

// A page leaving (including bfcache) releases its transport without clearing the saved intent.
window.addEventListener('pagehide', () => {
  pageLeaving = true;
  if (!run) return;
  const target = run.access?.target;
  if (target && loadReconnectTarget() === target && run.attempt === retryDelays.length && !run.wake) {
    // A reload can happen during a long HTTP/RTC attempt after its initial cooldown has elapsed.
    // Preserve a full cooldown from page exit without losing an existing mailbox delay.
    const schedule = nextRetry(run);
    const previous = run.schedule;
    if (previous) {
      schedule.at = Math.max(schedule.at, previous.at);
      schedule.wakeAt = Math.max(schedule.wakeAt, previous.wakeAt);
    }
    rememberRetry(target, schedule);
  }
  stopRun();
  useRemote.setState({ phase: 'idle', error: '', retry: undefined });
});
window.addEventListener('pageshow', () => { pageLeaving = false; });
window.addEventListener('storage', (event) => {
  if (event.key !== reconnectKey || !run?.access || event.oldValue !== run.access.target || event.newValue === run.access.target) return;
  stopRun();
  useRemote.setState({ phase: 'idle', error: '', retry: undefined });
});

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
