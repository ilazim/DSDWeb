// SPDX-License-Identifier: GPL-3.0-or-later
import type { Channel, Link } from './channel';
import type { CallInfo } from './audio/gate';
import { callPolicy, effectiveSelection, revealsEncrypted } from './call-policy';
import { randomToken } from './encoding';
import { decideCommand, filterFrame, filterGetResult, filterHistoryItem, mayReceiveSpectrum, remoteEventKey, type RadioNameLookup } from './filter';
import { clientStatement, hostStatement, verifySignature, type Identity } from './identity';
import { RemoteError } from './client';
import { inviteOptionsCommand, issueInviteCommand } from './invite-issuance';
import { hasControl, mayTakeOver, type ControlLock } from './lock';
import { defaultReceiverId, hasPermission, mayChooseReceiver, talkgroupLimit, type Role } from './permissions';
import {
  decodeClientMessage, defaultReceivePreferences, encodeMessage, envelope, limits, maxSharedNames, modeAllowsSpectrum, modeAllowsTopic, type BandwidthMode, type ClientMessage, type ErrorCode, type HostMessage, type LockStateMessage, type ReceivePreferences, type ReceiveState, type ReceiverEntry, type ReceiverTarget, type Topic,
} from './protocol';
import { HostRecordings, type RecordingSource } from './recordings';

export type ReceiverControls = NonNullable<Extract<HostMessage, { type: 'health' }>['controls']>;

export type AuditEntry =
  | { type: 'connected' | 'disconnected'; clientKey: string }
  | { type: 'rejected'; clientKey: string; reason: string }
  | { type: 'request'; clientKey: string; command: string }
  | { type: 'denied'; clientKey: string; command: string; reason: string }
  | { type: 'receiver'; clientKey: string; receiver: string };

export interface HostOptions {
  link: Link;
  identity: Identity;
  /** Returns the role of a device key, or undefined for one that is not a member. Unknown devices are refused. */
  authorize(clientKey: string, name: string | undefined): Role | undefined | Promise<Role | undefined>;
  /** Runs a command that the role filter already allowed. Its result is filtered again before it is sent. */
  execute(command: string, params: Record<string, unknown> | undefined, context: { clientKey: string; role: Role; receiver: string; stillAllowed(): boolean }): Promise<unknown>;
  inviteRequest?(command: string, params: Record<string, unknown> | undefined, stillConnected: () => boolean): Promise<unknown>;
  /** A recording provider receives the role to page over permitted entries. Results are filtered again before sending. */
  history?(kind: 'events' | 'recordings', page: { before?: number; limit: number }, receiver?: string, role?: Role): Promise<{ items: unknown[]; next?: number }>;
  recording?: RecordingSource;
  radioNames?(receiver: string): RadioNameLookup;
  audit?(entry: AuditEntry): void;
  now?: () => number;
  onAccessExpired?(): void;
  handshakeTimeoutMs?: number;
  /** The control lock shared by the connections of one host. Without it control commands are not serialized. */
  lock?: ControlLock;
  /** The lock of one receiver, when each receiver has its own. Takes precedence over `lock`. */
  lockFor?(receiver: string): ControlLock | undefined;
  /** The host's receivers. Without it there is one, and clients cannot choose. */
  receivers?: { defaultId: string; list(): ReceiverEntry[] };
}

/** What the host knows about one client's connection, for its dashboard. */
export interface ClientReport { concealedPct: number; delayMs: number; at: number }

const maxBuffered = 8 * 1024 * 1024;
const spectrumBuffered = 64 * 1024;

type State = 'hello' | 'auth' | 'ready' | 'rejecting' | 'closed';

/** The host's end of one client connection. Nothing leaves it before the client proves its identity, and every frame is filtered by role. */
export class HostConnection {
  #state: State = 'hello';
  #role?: Role;
  #roleRevision = 0;
  #mode: BandwidthMode = 'full';
  #receivePreferences: ReceivePreferences = defaultReceivePreferences;
  #receiveRevision = 0;
  #bandwidthRevision = 0;
  #lastReceiveUpdate = -Infinity;
  #receiver: string;
  #sentReceiverContext = false;
  #extendedControls = false;
  #lastHealth?: Parameters<HostConnection['publishHealth']>[0];
  #report?: ClientReport;
  #receiverRevision = 0;
  #preferencesByReceiver = new Map<string, ReceivePreferences>();
  #visibleEvents = new Set<string>();
  #latestEvents = new Map<string, unknown>();
  #latestCall?: unknown;
  #receiverListeners: ((id: string) => void)[] = [];
  #clientKey = '';
  #clientNonce = '';
  #hostNonce = randomToken();
  #pending = 0;
  #timer: ReturnType<typeof setTimeout>;
  #accessDeadline?: number;
  #accessTimer?: ReturnType<typeof setTimeout>;
  #readyListeners: (() => void)[] = [];
  #closeListeners: (() => void)[] = [];
  #roleListeners: ((role: Role) => void)[] = [];
  #modeListeners: ((mode: BandwidthMode) => void)[] = [];
  #preferenceListeners: ((preferences: ReceivePreferences) => void)[] = [];
  #rtcListeners: ((message: { kind: 'answer'; sdp: string }) => void)[] = [];
  readonly #options: HostOptions;
  readonly #recordings: HostRecordings;

  constructor(options: HostOptions) {
    this.#options = options;
    this.#receiver = options.receivers?.defaultId ?? defaultReceiverId;
    const { reliable } = options.link;
    this.#recordings = new HostRecordings({
      source: options.recording, role: () => this.#role, receiver: () => this.#receiver,
      buffered: () => reliable.bufferedAmount,
      reply: (id, result) => this.#reply(id, true, result),
      error: (id, code, message) => {
        if (code === 'denied') options.audit?.({ type: 'denied', clientKey: this.#clientKey, command: 'history.recording', reason: code });
        this.#error(code, message, id);
      },
      reset: (allowed) => this.#send({ ...envelope('recording_access'), allowed }),
    });
    reliable.onMessage((data) => { void this.#receive(data); });
    reliable.onClose(() => this.#shutdown());
    // The client has no business sending on the spectrum channel; whatever arrives is ignored.
    this.#timer = setTimeout(() => this.close('handshake timeout'), options.handshakeTimeoutMs ?? 10_000);
  }

  get role(): Role | undefined { return this.#role; }
  get clientKey(): string { return this.#clientKey; }
  get ready(): boolean { return this.#state === 'ready'; }
  get mode(): BandwidthMode { return this.#mode; }
  get receivePreferences(): ReceivePreferences { return this.#receivePreferences; }
  #receiveState(role: Role): ReceiveState {
    const { selection, audioMode } = this.#receivePreferences;
    return { revision: this.#receiveRevision, effectiveSelection: effectiveSelection(role, selection), audioMode };
  }
  /** The receiver that serves this client. */
  get receiver(): string { return this.#receiver; }
  /** The client's own audio measurements, when it has sent any. */
  get report(): ClientReport | undefined { return this.#report; }
  /** Called after a client moved to another receiver. */
  onReceiver(listener: (id: string) => void) { this.#receiverListeners.push(listener); }
  /** The WebRTC connection under this client, when there is one. */
  get peer(): RTCPeerConnection | undefined { return this.#options.link.peer; }
  onReady(listener: () => void) { this.#readyListeners.push(listener); }
  onClose(listener: () => void) { this.#closeListeners.push(listener); }

  /** Schedule a local cutoff, independent of directory refreshes. Traffic also checks the clock if timers stall. */
  setAccessDeadline(deadline?: number) {
    if (this.#state === 'closed' || this.#accessDeadline === deadline) return;
    this.#accessDeadline = deadline;
    clearTimeout(this.#accessTimer);
    if (deadline !== undefined) this.#scheduleAccessCutoff(deadline);
  }

  #scheduleAccessCutoff(deadline: number) {
    if (!this.enforceAccessDeadline()) return;
    const remaining = deadline - (this.#options.now ?? Date.now)();
    this.#accessTimer = setTimeout(() => this.#scheduleAccessCutoff(deadline), Math.max(1, Math.min(remaining, 2_147_483_647)));
  }

  enforceAccessDeadline(): boolean {
    if (this.#state === 'closed') return false;
    if (this.#accessDeadline !== undefined && this.#accessDeadline <= (this.#options.now ?? Date.now)()) {
      this.close('expired');
      this.#options.onAccessExpired?.();
      return false;
    }
    return true;
  }

  close(reason = 'closed') { this.#close(reason); }

  #close(reason: string, pendingNotice = false) {
    if (this.#state === 'closed') return;
    if (this.#clientKey && this.#state !== 'hello') this.#options.audit?.({ type: 'disconnected', clientKey: this.#clientKey });
    // Only a proven peer gets an intentional stop notice. Shut down its permissions immediately,
    // but give the existing reliable error frame time to leave before closing the transport.
    const stop = this.#state === 'ready' && (
      reason === 'sharing off' ? 'Sharing was turned off.' :
      reason === 'disconnected by host' ? 'The host disconnected this device.' :
      reason === 'expired' ? 'Invite access has expired.' :
      ['revoked', 'removed', 'banned', 'unknown'].includes(reason) ? 'This device no longer has access.' : undefined
    );
    // Do not use #send here: a transport error during close must not re-enter close().
    let notified = pendingNotice;
    const channel = this.#options.link.reliable;
    if (stop && channel.open && channel.bufferedAmount < maxBuffered) {
      try {
        channel.send(encodeMessage({ ...envelope('error'), error: { code: 'denied', message: stop } }));
        notified = true;
      } catch { /* The connection is already lost. */ }
    }
    this.#shutdown();
    if (notified) setTimeout(() => this.#options.link.close(), 250);
    else this.#options.link.close();
  }

  /** Applies a changed role at once, for example after the owner edits the member. */
  updateRole(role: Role) {
    if (this.#state !== 'ready') return;
    this.#roleRevision++;
    this.#receiveRevision++;
    this.#role = role;
    this.#visibleEvents.clear();
    this.#send({ ...envelope('ready'), role: { name: role.name, permissions: [...role.permissions] }, receive: this.#receiveState(role) });
    // A role that may no longer use the receiver it is on goes back to the default one.
    const selection = this.#receiverRevision;
    this.#roleListeners.forEach((listener) => listener(role));
    this.recheckReceiver();
    if (selection === this.#receiverRevision) {
      this.#recordings.reset();
      // The call frame is computed per role (details, counts and whether decrypted audio is playing), so a role edit re-sends it.
      if (this.#latestCall !== undefined) this.publish('call', this.#latestCall);
    }
  }

  onRoleChange(listener: (role: Role) => void) { this.#roleListeners.push(listener); }
  onModeChange(listener: (mode: BandwidthMode) => void) { this.#modeListeners.push(listener); }
  onReceivePreferences(listener: (preferences: ReceivePreferences) => void) { this.#preferenceListeners.push(listener); }

  /** Receives the client's answers to audio renegotiation offers (see `HostAudio`). */
  onRtc(listener: (message: { kind: 'answer'; sdp: string }) => void) { this.#rtcListeners.push(listener); }

  /** Sends a renegotiation offer. Only after the handshake, so a track is never offered to an unauthenticated peer. */
  sendRtc(sdp: string): boolean {
    if (this.#state !== 'ready') return false;
    return this.#send({ ...envelope('rtc'), kind: 'offer', sdp });
  }

  /**
   * Tells the client which calls are in the audio it hears now. Calls outside the role's talkgroups, or any of them
   * for a role without `audio.listen`, are refused here as well as by the mixer.
   */
  publishAudible(delayMs: number, calls: readonly CallInfo[]): boolean {
    const role = this.#role;
    if (this.#state !== 'ready' || !role || !hasPermission(role, 'audio.listen')) return false;
    // An encrypted call is audible only once the host applied a key to it: one without that marker is never listed or counted.
    const allowed = calls.filter(callPolicy(role, this.#receivePreferences.selection, true)).filter(({ enc, decrypted }) => !enc || decrypted === true);
    if (this.#mode === 'text') return false;
    // `audio.decrypted` lets a role hear an encrypted call, not learn who is on it. Without Encryption metadata the call is not
    // listed at all (no call id, slot, talkgroup, label or protocol): only how many are playing, as a bare count.
    const named = revealsEncrypted(role);
    const listed = named ? allowed : allowed.filter(({ enc }) => !enc);
    const anonymous = named ? 0 : allowed.filter(({ enc }) => enc).length;
    return this.#send({ ...envelope('audible'), delayMs: Math.round(delayMs), calls: listed.slice(0, limits.audibleCalls)
      .map(({ callId, slot, tg_id, tg_text, protocol_label, kind, enc, decrypted }) => ({ callId: callId?.slice(0, 128), slot, tg_id, tg_text, protocol_label, kind,
        ...(enc && decrypted && { enc: true as const, decrypted: true as const }) })),
      ...(anonymous > 0 && { encrypted: Math.min(anonymous, limits.audibleCalls) }) });
  }

  /** After a role change or a change in the receiver list: a client on a receiver it may no longer use goes back to the default one. */
  recheckReceiver() {
    const { role } = this;
    const receivers = this.#options.receivers;
    if (!role || !receivers || this.#state !== 'ready') return;
    const stillThere = receivers.list().some((entry) => entry.id === this.#receiver);
    if (!stillThere || !mayChooseReceiver(role, this.#receiver, receivers.defaultId)) {
      this.#receiver = receivers.defaultId;
      this.#lastHealth = undefined;
      this.#receiverRevision++;
      this.#recordings.reset();
      this.#report = undefined;
      this.#restoreReceiverPreferences(role);
      this.#receiverListeners.forEach((listener) => listener(this.#receiver));
    } else this.sendReceivers();
  }

  /** The receivers this role may choose, the default first. */
  choices(): ReceiverEntry[] {
    const role = this.#role;
    const receivers = this.#options.receivers;
    if (!role || !receivers) return [];
    return receivers.list().filter((entry) => mayChooseReceiver(role, entry.id, receivers.defaultId));
  }

  /** Announces selection context before any spectrum for this selection. Single-receiver sessions need no announcement. */
  sendReceivers(): boolean {
    const list = this.choices();
    if (this.#state !== 'ready' || (list.length < 2 && !this.#sentReceiverContext)) return false;
    const sent = this.#send({ ...envelope('receivers'), current: this.#receiver, selection: this.#receiverRevision, list });
    this.#sentReceiverContext ||= sent;
    return sent;
  }

  /** Sends the health of the receiver serving this client. */
  publishHealth(health: Omit<Extract<HostMessage, { type: 'health' }>, 'v' | 'type' | 'receiver' | 'controls'> & { name: string; controls?: ReceiverControls }): boolean {
    if (this.#state !== 'ready' || !this.#role) return false;
    this.#lastHealth = health;
    const { name, controls, ...rest } = health;
    const session = controls?.session;
    const visible = {
      ...(controls?.gainPpm && hasPermission(this.#role, 'control.tune') && { gainPpm: true }),
      ...(this.#extendedControls && controls?.standard === false && hasControl(this.#role) && { standard: false as const }),
      ...(session && hasPermission(this.#role, 'control.session') && { session: this.#extendedControls ? session : {
        armed: session.armed, busy: session.busy, iq: session.iq, mode: session.mode,
      } }),
    };
    return this.#send({ ...envelope('health'), receiver: { id: this.#receiver, name }, ...rest, ...(Object.keys(visible).length && { controls: visible }) });
  }

  /** Moves this client to another receiver when its role allows it. Returns false and audits the refusal otherwise. */
  chooseReceiver(id: string, preferences?: ReceivePreferences): boolean {
    const role = this.#role;
    const receivers = this.#options.receivers;
    const allowed = Boolean(role && receivers && receivers.list().some((entry) => entry.id === id) && mayChooseReceiver(role, id, receivers.defaultId));
    if (!role || !allowed) {
      this.#options.audit?.({ type: 'denied', clientKey: this.#clientKey, command: 'receiver.choose', reason: 'denied' });
      return false;
    }
    if (id !== this.#receiver) {
      this.#receiver = id;
      this.#lastHealth = undefined;
      this.#receiverRevision++;
      this.#recordings.reset();
      this.#report = undefined;
      this.#options.audit?.({ type: 'receiver', clientKey: this.#clientKey, receiver: id });
      // The client learns of the switch first, so it clears the old receiver's data before the new snapshot arrives.
      if (preferences) this.#preferencesByReceiver.set(id, preferences);
      this.#restoreReceiverPreferences(role);
      this.#receiverListeners.forEach((listener) => listener(id));
    } else this.sendReceivers();
    return true;
  }

  #restoreReceiverPreferences(role: Role) {
    this.#receivePreferences = this.#preferencesByReceiver.get(this.#receiver) ?? defaultReceivePreferences;
    this.#receiveRevision++;
    this.#visibleEvents.clear();
    this.#latestEvents.clear();
    this.#latestCall = undefined;
    this.sendReceivers();
    this.#send({ ...envelope('receive_state'), receive: this.#receiveState(role) });
  }

  /** Whether this client wants spectrum frames: its role allows them and its bandwidth mode keeps them. */
  get wantsSpectrum(): boolean { return Boolean(this.#role && mayReceiveSpectrum(this.#role) && modeAllowsSpectrum(this.#mode)); }

  /**
   * Shares talkgroup names with the client, only for talkgroups the role may see, and only to roles with `live.view`
   * or `audio.listen`. Returns whether a frame was sent.
   */
  publishNames(names: readonly { id: number; name: string }[]): boolean {
    const role = this.#role;
    if (this.#state !== 'ready' || !role || !(hasPermission(role, 'live.view') || hasPermission(role, 'audio.listen')) || this.#mode === 'audio') return false;
    const limit = talkgroupLimit(role);
    const muted = hasPermission(role, 'live.view') ? undefined : new Set(role.mutedTalkgroups);
    const talkgroups = names.filter((entry) => (!limit || limit.has(entry.id)) && !muted?.has(entry.id) && entry.name).slice(0, maxSharedNames)
      .map((entry) => ({ id: entry.id, name: entry.name.slice(0, 49) }));
    return this.#send({ ...envelope('names'), talkgroups });
  }

  /** Offers a telemetry frame. It leaves the host only in the form the connection's role allows. */
  publish(topic: Topic, data: unknown): boolean {
    const role = this.#role;
    const { reliable } = this.#options.link;
    if (this.#state !== 'ready' || !role || !reliable.open) return false;
    if (topic === 'call') this.#latestCall = data;
    const filtered = filterFrame(role, topic, data, this.#options.radioNames?.(this.#receiver), this.#receivePreferences.selection, this.#mode);
    if (topic === 'event') {
      const row = (data as { row?: unknown } | null)?.row;
      const key = remoteEventKey(row);
      if (key) {
        this.#latestEvents.delete(key);
        this.#latestEvents.set(key, row);
        if (this.#latestEvents.size > limits.historyPage * 2) this.#latestEvents.delete(this.#latestEvents.keys().next().value!);
        if (!filtered && modeAllowsTopic(this.#mode, topic) && this.#visibleEvents.delete(key)) {
          this.#send({ ...envelope('event_remove'), key });
        }
      }
    }
    if (!filtered || !modeAllowsTopic(this.#mode, topic)) return false;
    const sent = this.#send({ ...envelope('live'), topic, data: filtered });
    if (sent && topic === 'event') this.#rememberEvent(filtered.row);
    return sent;
  }

  #rememberEvent(row: unknown) {
    const key = remoteEventKey(row);
    if (!key) return;
    this.#visibleEvents.add(key);
    if (this.#visibleEvents.size > limits.historyPage * 4) this.#visibleEvents.delete(this.#visibleEvents.values().next().value!);
  }

  /** Offers a spectrum, waterfall, constellation or eye frame; dropped for roles without `live.spectrum`, in low/audio mode, and when the channel is congested. */
  publishSpectrum(frame: Omit<Extract<HostMessage, { type: 'spectrum' }>, 'v' | 'type' | 'receiver' | 'selection'>): boolean {
    const channel = this.#options.link.spectrum;
    if (this.#state !== 'ready' || !this.#role || !mayReceiveSpectrum(this.#role) || !modeAllowsSpectrum(this.#mode) || !channel?.open) return false;
    if (!this.enforceAccessDeadline() || channel.bufferedAmount > spectrumBuffered) return false;
    const selected = this.#sentReceiverContext ? { receiver: this.#receiver, selection: this.#receiverRevision } : {};
    try { channel.send(encodeMessage({ ...envelope('spectrum'), ...frame, ...selected }, 'spectrum')); return true; } catch { return false; }
  }

  #send(message: HostMessage, channel: Channel = this.#options.link.reliable): boolean {
    if (!this.enforceAccessDeadline() || !channel.open) return false;
    let text: string;
    try { text = encodeMessage(message); } catch { return false; }
    if (channel.bufferedAmount > maxBuffered) { this.close('client too slow'); return false; }
    try { channel.send(text); return true; }
    catch { this.close('could not send'); return false; }
  }

  #error(code: ErrorCode, message: string, id?: string) {
    this.#send({ ...envelope('error'), ...(id ? { id } : {}), error: { code, message } });
  }

  #reject(reason: string, code: ErrorCode = 'bad_message') {
    if (this.#clientKey) this.#options.audit?.({ type: 'rejected', clientKey: this.#clientKey, reason });
    // Let the authenticated host's refusal arrive as such, rather than as an indistinguishable dropped peer.
    const allowDelivery = code === 'unauthorized' && reason === 'not a member';
    const sent = this.#send({ ...envelope('error'), error: { code, message: reason } });
    this.#close(reason, allowDelivery && sent);
  }

  #shutdown() {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#role = undefined;
    this.#recordings.close();
    clearTimeout(this.#timer);
    clearTimeout(this.#accessTimer);
    this.#closeListeners.forEach((listener) => listener());
  }

  async #receive(raw: unknown) {
    if (!this.enforceAccessDeadline() || this.#state === 'rejecting') return;
    const decoded = decodeClientMessage(raw);
    if (!decoded.ok) {
      if (decoded.error.code === 'unsupported_version' && this.#state === 'hello') {
        // Give the reliable channel time to deliver the version error before closing the peer.
        this.#state = 'rejecting';
        this.#error(decoded.error.code, decoded.error.message);
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => this.close(decoded.error.message), 250);
        return;
      }
      return this.#reject(decoded.error.message, decoded.error.code);
    }
    const message = decoded.message;
    try {
      if (this.#state === 'hello') return await this.#hello(message);
      if (this.#state === 'auth') return await this.#auth(message);
      if (this.#state === 'ready') return await this.#ready(message);
    } catch { this.#reject('internal error', 'failed'); }
  }

  async #hello(message: ClientMessage) {
    if (message.type !== 'hello') return this.#reject('expected hello');
    this.#clientKey = message.clientKey;
    this.#clientNonce = message.nonce;
    const { identity, link } = this.#options;
    const signature = await identity.sign(hostStatement({
      fingerprint: link.localFingerprint, clientNonce: this.#clientNonce, hostNonce: this.#hostNonce,
      hostKey: identity.publicKey, clientKey: this.#clientKey,
    }));
    this.#state = 'auth';
    this.#name = message.name;
    this.#mode = message.mode ?? 'full';
    this.#send({ ...envelope('host_hello'), hostKey: identity.publicKey, nonce: this.#hostNonce, signature });
  }

  #name?: string;
  #display?: string;

  /** The name other clients see for this one: the host's stored member name, not what the client announced. */
  setLabel(name: string) { this.#display = name; }
  #label() { return this.#display || (this.#name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || 'Client'; }

  async #auth(message: ClientMessage) {
    if (message.type !== 'auth') return this.#reject('expected auth');
    const { identity, link } = this.#options;
    const valid = await verifySignature(this.#clientKey, clientStatement({
      hostFingerprint: link.localFingerprint, clientFingerprint: link.remoteFingerprint,
      clientNonce: this.#clientNonce, hostNonce: this.#hostNonce, hostKey: identity.publicKey, clientKey: this.#clientKey,
      mode: this.#mode, receivePreferences: message.receivePreferences,
    }), message.signature);
    if (!valid) return this.#reject('bad signature', 'unauthorized');
    const role = await this.#options.authorize(this.#clientKey, this.#name);
    if (!role) return this.#reject('not a member', 'unauthorized');
    if (this.#state !== 'auth') return;
    clearTimeout(this.#timer);
    this.#role = role;
    this.#receivePreferences = message.receivePreferences;
    this.#preferencesByReceiver.set(this.#receiver, this.#receivePreferences);
    this.#state = 'ready';
    this.#options.audit?.({ type: 'connected', clientKey: this.#clientKey });
    this.#send({ ...envelope('ready'), role: { name: role.name, permissions: [...role.permissions] }, receive: this.#receiveState(role) });
    this.sendReceivers();
    this.#readyListeners.forEach((listener) => listener());
  }

  async #ready(message: ClientMessage) {
    const role = this.#role;
    if (!role) return;
    switch (message.type) {
      case 'ping': this.#send({ ...envelope('pong'), t: message.t }); return;
      case 'request': return message.command === 'history.recording'
        ? await this.#recordings.request(message.id, message.params) : await this.#request(role, message);
      case 'history': return await this.#history(role, message);
      case 'receive_preferences': return this.#setReceivePreferences(role, message);
      case 'mode':
        if (this.#mode !== message.mode) {
          this.#mode = message.mode;
          this.#bandwidthRevision++;
          this.#visibleEvents.clear();
          this.#modeListeners.forEach((listener) => listener(message.mode));
        }
        return;
      case 'receiver': {
        const ok = this.chooseReceiver(message.receiver, message.receivePreferences);
        return ok ? this.#reply(message.id, true, { status: 'selected' }) : this.#reply(message.id, false, { code: 'denied', message: 'not permitted' });
      }
      case 'report': this.#report = { concealedPct: message.concealedPct, delayMs: message.delayMs, at: Date.now() }; return;
      case 'lock': return this.#lock(role, message);
      case 'rtc': this.#rtcListeners.forEach((listener) => listener({ kind: message.kind, sdp: message.sdp })); return;
      default: return this.#reject('unexpected message');
    }
  }

  #setReceivePreferences(role: Role, { id, selection, audioMode }: Extract<ClientMessage, { type: 'receive_preferences' }>) {
    const now = performance.now();
    if (now - this.#lastReceiveUpdate < 150) return this.#reply(id, false, { code: 'busy', message: 'Please wait before applying another change.' });
    this.#lastReceiveUpdate = now;
    if (!(hasPermission(role, 'live.view') || hasPermission(role, 'audio.listen') || hasPermission(role, 'history.events'))) {
      return this.#reply(id, false, { code: 'denied', message: 'This role cannot receive calls or events.' });
    }
    this.#receivePreferences = { selection, audioMode };
    this.#preferencesByReceiver.set(this.#receiver, this.#receivePreferences);
    this.#receiveRevision++;
    this.#visibleEvents.clear();
    const receive = this.#receiveState(role);
    this.#reply(id, true, receive);
    this.#send({ ...envelope('receive_state'), receive });
    this.#preferenceListeners.forEach((listener) => listener(this.#receivePreferences));
  }

  #reply(id: string, ok: true, result?: unknown): void;
  #reply(id: string, ok: false, error: { code: ErrorCode; message: string }): void;
  #reply(id: string, ok: boolean, payload?: unknown) {
    this.#send(ok
      ? { ...envelope('reply'), id, ok: true, ...(payload === undefined ? {} : { result: payload }) }
      : { ...envelope('reply'), id, ok: false, error: payload as { code: ErrorCode; message: string } });
  }

  async #request(role: Role, message: Extract<ClientMessage, { type: 'request' }>) {
    const { id, command } = message;
    const clientKey = this.#clientKey;
    // Old v1 clients validate health strictly. They keep the original shape unless they opt in.
    if (command === 'receiver.watch_controls') {
      if (!hasControl(role)) return this.#reply(id, false, { code: 'denied', message: 'not permitted' });
      if (message.params !== undefined) return this.#reply(id, false, { code: 'invalid_params', message: 'invalid parameters' });
      if (!this.#matchesTarget(message.target, true)) return this.#reply(id, false, { code: 'denied', message: 'receiver selection changed' });
      this.#extendedControls = true;
      if (this.#lastHealth) this.publishHealth(this.#lastHealth);
      return this.#reply(id, true);
    }
    if (this.#pending >= limits.pendingRequests) return this.#reply(id, false, { code: 'busy', message: 'too many requests' });
    if (command === inviteOptionsCommand || command === issueInviteCommand) {
      if (!this.#options.inviteRequest) return this.#reply(id, false, { code: 'unknown_command', message: 'unknown command' });
      this.#pending++;
      try {
        const result = await this.#options.inviteRequest(command, message.params, () => this.ready && this.enforceAccessDeadline());
        if (this.ready) this.#reply(id, true, result);
      } catch (error) {
        const failure = error instanceof RemoteError ? error : new RemoteError('failed', 'Could not issue a receiver invite.');
        this.#options.audit?.({ type: 'denied', clientKey, command, reason: failure.code });
        if (this.ready) this.#reply(id, false, { code: failure.code, message: failure.message });
      } finally { this.#pending--; }
      return;
    }
    const decision = decideCommand(role, command, message.params);
    if (!decision.allowed) {
      this.#options.audit?.({ type: 'denied', clientKey, command, reason: decision.reason });
      const text = { unknown_command: 'unknown command', denied: 'not permitted', invalid_params: 'invalid parameters' }[decision.reason];
      return this.#reply(id, false, { code: decision.reason, message: text });
    }
    const control = decision.permission.startsWith('control.');
    if (control && !this.#matchesTarget(message.target, command.startsWith('session.'))) {
      this.#options.audit?.({ type: 'denied', clientKey, command, reason: 'stale receiver' });
      return this.#reply(id, false, { code: 'denied', message: 'receiver selection changed' });
    }
    // Check the lock of the validated receiver before allowing any control command.
    const lock = this.#lockOf();
    const explicitLock = command === 'session.set_simultaneous' || (command === 'session.set_mode' && decision.params?.idleOnly === true);
    if ((explicitLock && lock?.snapshot().holder?.clientKey !== clientKey) || (lock && control && !lock.guard(clientKey, this.#label()))) {
      this.#options.audit?.({ type: 'denied', clientKey, command, reason: 'locked' });
      return this.#reply(id, false, { code: 'locked', message: 'another client holds the control lock' });
    }
    this.#options.audit?.({ type: 'request', clientKey, command });
    this.#pending++;
    const receiver = this.#receiver;
    const receiverRevision = this.#receiverRevision;
    const roleRevision = this.#roleRevision;
    const bandwidthRevision = this.#bandwidthRevision;
    const holdsGrant = control ? lock?.lease(clientKey) : undefined;
    const stillAllowed = () => this.enforceAccessDeadline() && this.#state === 'ready' && this.#receiverRevision === receiverRevision && this.#roleRevision === roleRevision && Boolean(this.#role
      && hasPermission(this.#role, decision.permission) && (!holdsGrant || holdsGrant()));
    try {
      const result = await this.#options.execute(command, decision.params, { clientKey, role, receiver, stillAllowed });
      // Role may have changed or the connection closed while the command ran.
      const current = this.#role;
      if (!current || this.#state !== 'ready') return;
      if (receiverRevision !== this.#receiverRevision || !hasPermission(current, decision.permission)) return this.#reply(id, false, { code: 'denied', message: 'not permitted' });
      if (command === 'get') {
        const topic = decision.params?.what as Topic;
        const latest = this.#latestCall;
        const data = topic === 'call' && latest !== undefined ? { what: 'call', data: latest } : result;
        const filtered = filterGetResult(current, data, this.#options.radioNames?.(receiver), this.#receivePreferences.selection, topic, this.#mode);
        if (bandwidthRevision !== this.#bandwidthRevision || !modeAllowsTopic(this.#mode, topic)) {
          return this.#reply(id, false, { code: 'denied', message: 'Unavailable in this bandwidth mode' });
        }
        return filtered === undefined ? this.#reply(id, false, { code: 'denied', message: 'not permitted' }) : this.#reply(id, true, filtered);
      }
      const { cmd, status } = (typeof result === 'object' && result !== null ? result : {}) as { cmd?: unknown; status?: unknown };
      this.#reply(id, true, { ...(typeof cmd === 'string' ? { cmd: cmd.slice(0, 64) } : {}), ...(typeof status === 'string' ? { status: status.slice(0, 32) } : {}) });
    } catch {
      this.#reply(id, false, { code: 'failed', message: 'command failed' });
    } finally { this.#pending--; }
  }

  /** Sends the lock state this connection may see (nothing for roles without control permissions). */
  sendLockState(state: LockStateMessage | undefined): boolean {
    if (this.#state !== 'ready' || !state) return false;
    return this.#send({ ...envelope('lock_state'), state });
  }

  #lockOf(): ControlLock | undefined { return this.#options.lockFor?.(this.#receiver) ?? this.#options.lock; }

  #matchesTarget(target: ReceiverTarget | undefined, explicit = false) {
    // Legacy single-receiver requests are safe only before any selection transition, including a fallback.
    return target ? target.receiver === this.#receiver && target.selection === this.#receiverRevision : !explicit && this.#receiverRevision === 0;
  }

  #lock(role: Role, message: Extract<ClientMessage, { type: 'lock' }>) {
    const { id, action } = message;
    const lock = this.#lockOf();
    const clientKey = this.#clientKey;
    const deny = () => {
      this.#options.audit?.({ type: 'denied', clientKey, command: `lock.${action}`, reason: 'denied' });
      this.#reply(id, false, { code: 'denied', message: 'not permitted' });
    };
    if (!lock || !hasControl(role) || (action === 'takeover' && !mayTakeOver(role))) return deny();
    if (!this.#matchesTarget(message.target)) return deny();
    const name = this.#label();
    if (action === 'release') return this.#reply(id, true, { status: lock.release(clientKey) ? 'released' : 'not held' });
    if (action === 'takeover') { lock.takeOver(clientKey, name); return this.#reply(id, true, { status: 'held' }); }
    const result = lock.request(clientKey, name);
    if (result === 'full') return this.#reply(id, false, { code: 'busy', message: 'too many requests' });
    this.#reply(id, true, { status: result === 'granted' ? 'held' : 'requested' });
  }

  async #history(role: Role, message: Extract<ClientMessage, { type: 'history' }>) {
    const { id, kind } = message;
    const needed = kind === 'events' ? 'history.events' : 'history.recordings';
    if (!hasPermission(role, needed) || !this.#options.history) {
      this.#options.audit?.({ type: 'denied', clientKey: this.#clientKey, command: `history.${kind}`, reason: 'denied' });
      return this.#error('denied', 'not permitted', id);
    }
    if (this.#pending >= limits.pendingRequests) return this.#error('busy', 'too many requests', id);
    this.#pending++;
    const receiver = this.#receiver;
    const receiverRevision = this.#receiverRevision;
    const roleRevision = this.#roleRevision;
    const bandwidthRevision = this.#bandwidthRevision;
    try {
      const query = { before: message.before, limit: message.limit };
      const page = kind === 'recordings' ? await this.#options.history(kind, query, receiver, role)
        : this.#options.receivers ? await this.#options.history(kind, query, receiver) : await this.#options.history(kind, query);
      const current = this.#role;
      if (!current || this.#state !== 'ready') return;
      if (receiverRevision !== this.#receiverRevision || !hasPermission(current, needed) || (kind === 'recordings' && roleRevision !== this.#roleRevision)) {
        return this.#error('denied', 'not permitted', id);
      }
      const names = kind === 'events' ? this.#options.radioNames?.(receiver) : undefined;
      const items = page.items.slice(0, message.limit).map((item) => {
        const key = kind === 'events' ? remoteEventKey(item) : undefined;
        return filterHistoryItem(current, kind, (key && this.#latestEvents.get(key)) || item, names, this.#receivePreferences.selection);
      }).filter((item) => item !== undefined);
      if (kind === 'events' && (bandwidthRevision !== this.#bandwidthRevision || !modeAllowsTopic(this.#mode, 'event'))) {
        return this.#error('denied', 'Unavailable in this bandwidth mode', id);
      }
      if (this.#send({ ...envelope('history_page'), id, kind, items, ...(page.next === undefined ? {} : { next: page.next }) }) && kind === 'events') {
        items.forEach((item) => this.#rememberEvent(item));
      }
    } catch { this.#error('failed', 'history failed', id); } finally { this.#pending--; }
  }
}
