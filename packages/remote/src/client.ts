// SPDX-License-Identifier: GPL-3.0-or-later
import type { Link } from './channel';
import { fromBase64Url, randomToken } from './encoding';
import { clientStatement, hostStatement, safetyNumber, verifySignature, timingSafeEqual, type Identity } from './identity';
import { defaultReceiverId } from './permissions';
import {
  decodeHostMessage, defaultReceivePreferences, encodeMessage, envelope, limits, receivePreferencesSchema, receiveStateSchema, type BandwidthMode, type ErrorCode, type HostMessage, type LockStateMessage, type ReceivePreferences, type ReceiveState, type ReceiverTarget, type RoleSummary, type Topic,
} from './protocol';
import { recordingAccess, recordingChunk, recordingChunkBytes, recordingOpened } from './recordings';

export class RemoteError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'RemoteError';
  }
}

type Live = Extract<HostMessage, { type: 'live' }>;
type Spectrum = Extract<HostMessage, { type: 'spectrum' }>;
type Audible = Extract<HostMessage, { type: 'audible' }>;
export type Health = Omit<Extract<HostMessage, { type: 'health' }>, 'v' | 'type'>;
export type Receivers = Omit<Extract<HostMessage, { type: 'receivers' }>, 'v' | 'type'>;

export interface ClientOptions {
  link: Link;
  identity: Identity;
  /** The host public key from the invite. The connection fails unless the host proves it holds this key. */
  pinnedHostKey: string;
  name?: string;
  /** The bandwidth mode to start in; the host sends nothing outside it from the first frame. */
  mode?: BandwidthMode;
  receivePreferences?: ReceivePreferences;
  timeoutMs?: number;
}

export interface Session {
  role: RoleSummary;
  receive: ReceiveState;
  /** Code to compare with the one the host shows, for hosts paired without a trusted invite. */
  safetyNumber: string;
}

type Waiter = { resolve(value: HostMessage): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

/** The client's end of a connection. `connect()` resolves only after the host has proven the pinned key and accepted this device. */
export class ClientConnection {
  readonly #options: ClientOptions;
  readonly #waiters = new Map<string, Waiter>();
  readonly #lockListeners: ((state: LockStateMessage) => void)[] = [];
  readonly #live: ((frame: Live) => void)[] = [];
  readonly #spectrum: ((frame: Spectrum) => void)[] = [];
  readonly #closed: ((reason: string, error: RemoteError) => void)[] = [];
  readonly #audible: ((frame: Audible) => void)[] = [];
  #lastAudible?: Audible;
  readonly #rtc: ((sdp: string) => void)[] = [];
  readonly #health: ((health: Health) => void)[] = [];
  readonly #roles: ((role: RoleSummary) => void)[] = [];
  readonly #receiveListeners: ((state: ReceiveState) => void)[] = [];
  readonly #eventRemovals: ((key: string) => void)[] = [];
  readonly #receivers: ((receivers: Receivers) => void)[] = [];
  readonly #recordingAccess = new Set<(allowed: boolean) => void>();
  readonly #names: ((talkgroups: { id: number; name: string }[]) => void)[] = [];
  readonly #pendingRtc: string[] = [];
  #handshake?: { type: HostMessage['type']; resolve(message: HostMessage): void; reject(error: Error): void };
  #ping?: { id: number; received: () => void };
  #open = true;
  #next = 0;
  #role?: RoleSummary;
  #receiveState?: ReceiveState;
  #receiverContext?: Receivers;
  #receivingRecording = false;
  #recordingRevision = 0;

  constructor(options: ClientOptions) {
    this.#options = options;
    options.link.reliable.onMessage((data) => this.#receive(data, 'reliable'));
    options.link.reliable.onClose(() => this.#end(new RemoteError('closed', 'Connection lost.'), 'connection closed'));
    options.link.spectrum?.onMessage((data) => this.#receive(data, 'spectrum'));
  }

  get role(): RoleSummary | undefined { return this.#role; }
  get hostKey(): string { return this.#options.pinnedHostKey; }
  get receiveState(): ReceiveState | undefined { return this.#receiveState; }
  onRole(listener: (role: RoleSummary) => void) { this.#roles.push(listener); }
  onReceiveState(listener: (state: ReceiveState) => void) { this.#receiveListeners.push(listener); }
  onEventRemove(listener: (key: string) => void) { this.#eventRemovals.push(listener); }
  onLive(listener: (frame: Live) => void) { this.#live.push(listener); }
  onSpectrum(listener: (frame: Spectrum) => void) { this.#spectrum.push(listener); }
  onClose(listener: (reason: string, error: RemoteError) => void) { this.#closed.push(listener); }
  /** Checks the authenticated link, even if the host has no live radio data to send. */
  ping(received: () => void) {
    if (!this.#open || !this.#role) throw new RemoteError('closed', 'Connection lost.');
    const id = ++this.#next;
    this.#ping = { id, received };
    this.#options.link.reliable.send(encodeMessage({ ...envelope('ping'), t: id }));
  }
  /** Calls audible now, with the delay the audio carries (see `HostAudio.publishAudible`). */
  onAudible(listener: (frame: Audible) => void) {
    this.#audible.push(listener);
    if (this.#lastAudible) listener(this.#lastAudible);
  }
  /** The state of the receiver that serves this client: up or down, last decode, input kind. */
  onHealth(listener: (health: Health) => void) { this.#health.push(listener); }
  /** The receivers this client may choose, with the current one and its selection context. */
  onReceivers(listener: (receivers: Receivers) => void) { this.#receivers.push(listener); }

  onRecordingAccess(listener: (allowed: boolean) => void) {
    this.#recordingAccess.add(listener);
    return () => { this.#recordingAccess.delete(listener); };
  }

  /** Subscribes to recording access changes without sending new messages to older clients. */
  async watchRecordings(): Promise<boolean> {
    const result = recordingAccess.safeParse(await this.request('history.recording', { action: 'watch' }));
    if (!result.success) throw new RemoteError('bad_message', 'Invalid recording access response');
    return result.data.allowed;
  }

  /** Fetches one WAV, asking for the next chunk only after the previous one has arrived and been validated. */
  async fetchRecording(recording: string, signal?: AbortSignal): Promise<Blob> {
    signal?.throwIfAborted();
    if (this.#receivingRecording) throw new RemoteError('busy', 'A recording transfer is in progress');
    const transfer = randomToken();
    const revision = this.#recordingRevision;
    const check = () => {
      signal?.throwIfAborted();
      if (revision !== this.#recordingRevision) throw new RemoteError('denied', 'Recording access changed');
    };
    const cancel = () => { void this.request('history.recording', { action: 'cancel', transfer }).catch(() => undefined); };
    this.#receivingRecording = true;
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const opened = recordingOpened.safeParse(await this.request('history.recording', { action: 'open', recording, transfer }));
      check();
      if (!opened.success) throw new RemoteError('bad_message', 'Invalid recording size');
      const { bytes } = opened.data;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      for (let offset = 0; offset < bytes; offset += recordingChunkBytes) {
        const result = recordingChunk.safeParse(await this.request('history.recording', { action: 'read', transfer, offset }));
        check();
        if (!result.success || result.data.offset !== offset || result.data.data.length % 4 === 1) {
          throw new RemoteError('bad_message', 'Invalid recording chunk');
        }
        const data = fromBase64Url(result.data.data);
        if (data.length !== Math.min(recordingChunkBytes, bytes - offset)) throw new RemoteError('bad_message', 'Invalid recording chunk size');
        chunks.push(data);
      }
      return new Blob(chunks, { type: 'audio/wav' });
    } catch (error) {
      if (!signal?.aborted) cancel();
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#receivingRecording = false;
    }
  }

  /** Asks to be served by another receiver. Rejects with `denied` when the role does not allow it. */
  async chooseReceiver(receiver: string, timeoutMs = 15_000, receivePreferences?: ReceivePreferences): Promise<void> {
    const reply = await this.#call({ ...envelope('receiver'), id: this.#id(), receiver, receivePreferences }, timeoutMs);
    if (reply.type !== 'reply') throw new RemoteError('bad_message', 'unexpected reply');
    if (!reply.ok) throw new RemoteError(reply.error.code, reply.error.message);
  }

  /** Tells the host how the audio sounds here, for its dashboard. */
  sendReport(report: { concealedPct: number; delayMs: number }) {
    if (!this.#open || !this.#role) return;
    this.#options.link.reliable.send(encodeMessage({ ...envelope('report'),
      concealedPct: Math.min(100, Math.max(0, Number.isFinite(report.concealedPct) ? report.concealedPct : 0)),
      delayMs: Math.min(130_000, Math.max(0, Math.round(Number.isFinite(report.delayMs) ? report.delayMs : 0))) }));
  }

  /** Called whenever the host reports the control lock (only roles with control permissions get it). */
  onLock(listener: (state: LockStateMessage) => void) { this.#lockListeners.push(listener); }

  /** Asks the host for the control lock, gives it up, or (members.manage) takes it over. */
  async lock(action: 'request' | 'release' | 'takeover', timeoutMs = 15_000, target = this.#target()): Promise<string | undefined> {
    const reply = await this.#call({ ...envelope('lock'), id: this.#id(), action, ...(target && { target }) }, timeoutMs);
    if (reply.type !== 'reply') throw new RemoteError('bad_message', 'unexpected reply');
    if (!reply.ok) throw new RemoteError(reply.error.code, reply.error.message);
    return (reply.result as { status?: string } | undefined)?.status;
  }
  /** The host's renegotiation offers, which carry the audio track. Answer with `sendRtcAnswer`. */
  onRtcOffer(listener: (sdp: string) => void) {
    this.#rtc.push(listener);
    for (const sdp of this.#pendingRtc.splice(0)) listener(sdp);
  }
  sendRtcAnswer(sdp: string) {
    if (!this.#open || !this.#role) throw new RemoteError('closed', 'not connected');
    this.#options.link.reliable.send(encodeMessage({ ...envelope('rtc'), kind: 'answer', sdp }));
  }
  get peer(): RTCPeerConnection | undefined { return this.#options.link.peer; }
  /** Talkgroup names the host shares, already limited to what the role may see. */
  onNames(listener: (talkgroups: { id: number; name: string }[]) => void) { this.#names.push(listener); }
  /** Asks the host for less traffic. The host applies it to what it sends; it can never ask for more than the role allows. */
  setMode(mode: BandwidthMode) {
    if (!this.#open || !this.#role) throw new RemoteError('closed', 'not connected');
    this.#options.link.reliable.send(encodeMessage({ ...envelope('mode'), mode }));
  }

  async setReceivePreferences(preferences: ReceivePreferences, timeoutMs = 15_000): Promise<ReceiveState> {
    const parsed = receivePreferencesSchema.safeParse(preferences);
    if (!parsed.success) throw new RemoteError('invalid_params', 'Invalid receive preferences');
    const reply = await this.#call({ ...envelope('receive_preferences'), id: this.#id(), ...parsed.data }, timeoutMs);
    if (reply.type !== 'reply') throw new RemoteError('bad_message', 'Unexpected receive preferences reply');
    if (!reply.ok) throw new RemoteError(reply.error.code, reply.error.message);
    const state = receiveStateSchema.safeParse(reply.result);
    if (!state.success) throw new RemoteError('bad_message', 'Invalid receive preferences reply');
    return state.data;
  }

  close() { this.#end(new RemoteError('closed', 'Connection closed.'), 'closed'); this.#options.link.close(); }

  async connect(): Promise<Session> {
    const { link, identity, pinnedHostKey } = this.#options;
    const timeoutMs = this.#options.timeoutMs ?? 10_000;
    const expect = <T extends HostMessage['type']>(type: T) => new Promise<Extract<HostMessage, { type: T }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new RemoteError('timeout', 'handshake timed out')), timeoutMs);
      this.#handshake = {
        type,
        resolve: (message) => {
          clearTimeout(timer);
          if (message.type === type) resolve(message as Extract<HostMessage, { type: T }>);
          else reject(new RemoteError(message.type === 'error' ? message.error.code : 'bad_message', message.type === 'error' ? message.error.message : 'unexpected message'));
        },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
    });
    try {
      const clientNonce = randomToken();
      const hostHello = expect('host_hello');
      link.reliable.send(encodeMessage({
        ...envelope('hello'), clientKey: identity.publicKey, nonce: clientNonce, ...(this.#options.name ? { name: this.#options.name } : {}),
        ...(this.#options.mode ? { mode: this.#options.mode } : {}),
      }));
      const hello = await hostHello;
      // The pinned key is the only trust anchor: a different key, or a signature over any other
      // fingerprint or nonce, means the peer is not the host from the invite.
      const valid = timingSafeEqual(hello.hostKey, pinnedHostKey) && await verifySignature(pinnedHostKey, hostStatement({
        fingerprint: link.remoteFingerprint, clientNonce, hostNonce: hello.nonce, hostKey: pinnedHostKey, clientKey: identity.publicKey,
      }), hello.signature);
      if (!valid) throw new RemoteError('unauthorized', 'host identity does not match the invite');
      const receivePreferences = receivePreferencesSchema.parse(this.#options.receivePreferences ?? defaultReceivePreferences);
      const signature = await identity.sign(clientStatement({
        hostFingerprint: link.remoteFingerprint, clientFingerprint: link.localFingerprint,
        clientNonce, hostNonce: hello.nonce, hostKey: pinnedHostKey, clientKey: identity.publicKey,
        mode: this.#options.mode, receivePreferences,
      }));
      const ready = expect('ready');
      link.reliable.send(encodeMessage({ ...envelope('auth'), signature, receivePreferences }));
      const { role, receive } = await ready;
      return { role, receive, safetyNumber: await safetyNumber(pinnedHostKey, identity.publicKey) };
    } catch (error) {
      this.#handshake = undefined;
      this.close();
      throw error;
    }
  }

  /** Sends a control request and resolves with the host's result, or rejects with its refusal. */
  request(command: string, params?: Record<string, unknown>, timeoutMs = 15_000, target = this.#target()): Promise<unknown> {
    return this.#call({ ...envelope('request'), id: this.#id(), command, ...(params ? { params } : {}), ...(target && { target }) }, timeoutMs).then((reply) => {
      if (reply.type !== 'reply') throw new RemoteError('bad_message', 'unexpected reply');
      if (!reply.ok) throw new RemoteError(reply.error.code, reply.error.message);
      return reply.result;
    });
  }

  #target(): ReceiverTarget | undefined {
    const context = this.#receiverContext;
    if (context?.selection !== undefined) return { receiver: context.current, selection: context.selection };
    return undefined;
  }

  async history(kind: 'events' | 'recordings', page: { before?: number; limit?: number } = {}, timeoutMs = 15_000) {
    const limit = Math.min(page.limit ?? 50, limits.historyPage);
    const reply = await this.#call({
      ...envelope('history'), id: this.#id(), kind, limit, ...(page.before === undefined ? {} : { before: page.before }),
    }, timeoutMs);
    if (reply.type !== 'history_page' || reply.kind !== kind) throw new RemoteError('bad_message', 'unexpected reply');
    return { items: reply.items, next: reply.next };
  }

  #id() { return `r${++this.#next}`; }

  #call(message: Parameters<typeof encodeMessage>[0] & { id: string }, timeoutMs: number): Promise<HostMessage> {
    if (!this.#open || !this.#role) return Promise.reject(new RemoteError('closed', 'not connected'));
    if (this.#waiters.size >= limits.pendingRequests) return Promise.reject(new RemoteError('busy', 'too many requests'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#waiters.delete(message.id); reject(new RemoteError('timeout', 'request timed out')); }, timeoutMs);
      this.#waiters.set(message.id, { resolve, reject, timer });
      try { this.#options.link.reliable.send(encodeMessage(message)); } catch (error) {
        clearTimeout(timer);
        this.#waiters.delete(message.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #receive(raw: unknown, channel: 'reliable' | 'spectrum') {
    if (!this.#open) return;
    const decoded = decodeHostMessage(raw, channel);
    if (!decoded.ok) {
      if (channel === 'reliable') {
        this.#end(new RemoteError(decoded.error.code, decoded.error.message), `protocol error: ${decoded.error.message}`);
        this.#options.link.close();
      }
      return;
    }
    const message = decoded.message;
    if (channel === 'spectrum') {
      if (message.type === 'spectrum' && this.#open && this.#role && this.#matchesSelection(message)) this.#spectrum.forEach((listener) => listener(message));
      return;
    }
    if (this.#handshake) {
      // Reliable frames may already be queued behind ready. Let them reach the listeners even if connect() has
      // not resumed yet, so the first snapshot and receiver context aren't discarded.
      const handshake = this.#handshake;
      if (message.type === 'ready' && handshake.type === 'ready') {
        this.#role = message.role;
        this.#applyReceiveState(message.receive);
        this.#handshake = undefined;
      }
      if (message.type === 'error' && !message.id) {
        // Preserve an explicit handshake error instead of replacing it with the ensuing transport close.
        this.#end(new RemoteError(message.error.code, message.error.message));
        this.#options.link.close();
        return;
      }
      return handshake.resolve(message);
    }
    if (!this.#role) return;
    switch (message.type) {
      case 'pong':
        if (this.#ping?.id === message.t) {
          const { received } = this.#ping;
          this.#ping = undefined;
          received();
        }
        return;
      case 'ready':
        this.#role = message.role;
        this.#roles.forEach((listener) => listener(message.role));
        this.#applyReceiveState(message.receive);
        return;
      case 'receive_state': this.#applyReceiveState(message.receive); return;
      case 'event_remove': this.#eventRemovals.forEach((listener) => listener(message.key)); return;
      case 'live': this.#live.forEach((listener) => listener(message)); return;
      case 'audible': this.#lastAudible = message; this.#audible.forEach((listener) => listener(message)); return;
      case 'health': {
        const { v: _v, type: _type, ...health } = message;
        this.#health.forEach((listener) => listener(health));
        return;
      }
      case 'receivers': {
        const { v: _v, type: _type, ...receivers } = message;
        this.#receiverContext = receivers;
        this.#receivers.forEach((listener) => listener(receivers));
        return;
      }
      case 'names': this.#names.forEach((listener) => listener(message.talkgroups)); return;
      case 'recording_access':
        this.#recordingRevision++;
        this.#recordingAccess.forEach((listener) => listener(message.allowed));
        return;
      case 'lock_state': this.#lockListeners.forEach((listener) => listener(message.state)); return;
      case 'rtc':
        // The host offers right after `ready`, possibly before the app has attached its audio handler.
        if (this.#rtc.length) this.#rtc.forEach((listener) => listener(message.sdp));
        else this.#pendingRtc.push(message.sdp);
        return;
      case 'reply': case 'history_page': this.#settle(message.id, message); return;
      case 'error':
        if (message.id) this.#settle(message.id, message);
        else if (message.error.code === 'denied') {
          this.#end(new RemoteError('denied', `The receiver closed the connection. ${message.error.message}`));
          this.#options.link.close();
        }
        return;
      default: return;
    }
  }

  #applyReceiveState(state: ReceiveState) {
    if (this.#receiveState && this.#receiveState.revision >= state.revision) return;
    this.#receiveState = state;
    if (this.#lastAudible) {
      this.#lastAudible = { ...this.#lastAudible, calls: [] };
      this.#audible.forEach((listener) => listener(this.#lastAudible!));
    }
    this.#receiveListeners.forEach((listener) => listener(state));
  }

  #matchesSelection(frame: Spectrum): boolean {
    const context = this.#receiverContext;
    // Untagged (or previously main-tagged) frames are only safe until a host announces receiver choices.
    if (!context) return frame.selection === undefined && (frame.receiver === undefined || frame.receiver === defaultReceiverId);
    return context.selection !== undefined && frame.selection === context.selection && frame.receiver === context.current;
  }

  #settle(id: string, message: HostMessage) {
    const waiter = this.#waiters.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.#waiters.delete(id);
    if (message.type === 'error') waiter.reject(new RemoteError(message.error.code, message.error.message));
    else waiter.resolve(message);
  }

  #end(error: RemoteError, reason = error.message) {
    if (!this.#open) return;
    this.#open = false;
    this.#role = undefined;
    this.#ping = undefined;
    this.#handshake?.reject(error);
    for (const waiter of this.#waiters.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    this.#waiters.clear();
    this.#closed.forEach((listener) => listener(reason, error));
  }
}

export type { Topic };
