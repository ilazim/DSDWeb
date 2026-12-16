// SPDX-License-Identifier: GPL-3.0-or-later
import type { Channel, Link } from './channel';
import { randomToken } from './encoding';
import { decideCommand, filterFrame, filterGetResult, filterHistoryItem, mayReceiveSpectrum } from './filter';
import { clientStatement, hostStatement, verifySignature, type Identity } from './identity';
import { hasControl, mayTakeOver, type ControlLock } from './lock';
import { hasPermission, talkgroupAllowed, talkgroupLimit, type Role } from './permissions';
import {
  decodeClientMessage, encodeMessage, envelope, limits, maxSharedNames, modeAllowsSpectrum, modeAllowsTopic, type AudibleCall, type BandwidthMode, type ClientMessage, type ErrorCode, type HostMessage, type LockStateMessage, type Topic,
} from './protocol';

export type AuditEntry =
  | { type: 'connected' | 'disconnected'; clientKey: string }
  | { type: 'rejected'; clientKey: string; reason: string }
  | { type: 'request'; clientKey: string; command: string }
  | { type: 'denied'; clientKey: string; command: string; reason: string };

export interface HostOptions {
  link: Link;
  identity: Identity;
  /** Returns the role of a device key, or undefined for one that is not a member. Unknown devices are refused. */
  authorize(clientKey: string, name: string | undefined): Role | undefined | Promise<Role | undefined>;
  /** Runs a command that the role filter already allowed. Its result is filtered again before it is sent. */
  execute(command: string, params: Record<string, unknown> | undefined, context: { clientKey: string; role: Role }): Promise<unknown>;
  history?(kind: 'events' | 'recordings', page: { before?: number; limit: number }): Promise<{ items: unknown[]; next?: number }>;
  audit?(entry: AuditEntry): void;
  handshakeTimeoutMs?: number;
  /** The control lock shared by the connections of one host. Without it control commands are not serialized. */
  lock?: ControlLock;
}

const maxBuffered = 8 * 1024 * 1024;
const spectrumBuffered = 64 * 1024;

type State = 'hello' | 'auth' | 'ready' | 'closed';

/** The host's end of one client connection. Nothing leaves it before the client proves its identity, and every frame is filtered by role. */
export class HostConnection {
  #state: State = 'hello';
  #role?: Role;
  #mode: BandwidthMode = 'full';
  #clientKey = '';
  #clientNonce = '';
  #hostNonce = randomToken();
  #pending = 0;
  #timer: ReturnType<typeof setTimeout>;
  #readyListeners: (() => void)[] = [];
  #closeListeners: (() => void)[] = [];
  #roleListeners: ((role: Role) => void)[] = [];
  #rtcListeners: ((message: { kind: 'answer'; sdp: string }) => void)[] = [];
  readonly #options: HostOptions;

  constructor(options: HostOptions) {
    this.#options = options;
    const { reliable } = options.link;
    reliable.onMessage((data) => { void this.#receive(data); });
    reliable.onClose(() => this.#shutdown());
    // The client has no business sending on the spectrum channel; whatever arrives is ignored.
    this.#timer = setTimeout(() => this.close('handshake timeout'), options.handshakeTimeoutMs ?? 10_000);
  }

  get role(): Role | undefined { return this.#role; }
  get clientKey(): string { return this.#clientKey; }
  get ready(): boolean { return this.#state === 'ready'; }
  /** The WebRTC connection under this client, when there is one. */
  get peer(): RTCPeerConnection | undefined { return this.#options.link.peer; }
  onReady(listener: () => void) { this.#readyListeners.push(listener); }
  onClose(listener: () => void) { this.#closeListeners.push(listener); }

  close(reason = 'closed') {
    if (this.#state === 'closed') return;
    if (this.#clientKey && this.#state !== 'hello') this.#options.audit?.({ type: 'disconnected', clientKey: this.#clientKey });
    void reason;
    this.#shutdown();
    this.#options.link.close();
  }

  /** Applies a changed role at once, for example after the owner edits the member. */
  updateRole(role: Role) {
    if (this.#state !== 'ready') return;
    this.#role = role;
    this.#roleListeners.forEach((listener) => listener(role));
  }

  onRoleChange(listener: (role: Role) => void) { this.#roleListeners.push(listener); }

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
  publishAudible(delayMs: number, calls: readonly AudibleCall[]): boolean {
    const role = this.#role;
    if (this.#state !== 'ready' || !role || !hasPermission(role, 'audio.listen')) return false;
    const allowed = calls.filter((call) => talkgroupAllowed(role, call.tg_id) && !role.mutedTalkgroups?.includes(call.tg_id));
    return this.#send({ ...envelope('audible'), delayMs: Math.round(delayMs), calls: allowed.slice(0, 8) });
  }

  /** Whether this client wants spectrum frames: its role allows them and its bandwidth mode keeps them. */
  get wantsSpectrum(): boolean { return Boolean(this.#role && mayReceiveSpectrum(this.#role) && modeAllowsSpectrum(this.#mode)); }

  /**
   * Shares talkgroup names with the client, only for talkgroups the role may see, and only to roles with `live.view`
   * or `audio.listen`. Returns whether a frame was sent.
   */
  publishNames(names: readonly { id: number; name: string }[]): boolean {
    const role = this.#role;
    if (this.#state !== 'ready' || !role || !(hasPermission(role, 'live.view') || hasPermission(role, 'audio.listen'))) return false;
    const limit = talkgroupLimit(role);
    const talkgroups = names.filter((entry) => (!limit || limit.has(entry.id)) && entry.name).slice(0, maxSharedNames)
      .map((entry) => ({ id: entry.id, name: entry.name.slice(0, 49) }));
    return this.#send({ ...envelope('names'), talkgroups });
  }

  /** Offers a telemetry frame. It leaves the host only in the form the connection's role allows. */
  publish(topic: Topic, data: unknown): boolean {
    const role = this.#role;
    const { reliable } = this.#options.link;
    if (this.#state !== 'ready' || !role || !reliable.open) return false;
    if (!modeAllowsTopic(this.#mode, topic)) return false;
    const filtered = filterFrame(role, topic, data);
    if (!filtered) return false;
    return this.#send({ ...envelope('live'), topic, data: filtered });
  }

  /** Offers a spectrum, waterfall or constellation frame; dropped for roles without `live.spectrum` and when the channel is congested. */
  publishSpectrum(frame: Omit<Extract<HostMessage, { type: 'spectrum' }>, 'v' | 'type'>): boolean {
    const channel = this.#options.link.spectrum;
    if (this.#state !== 'ready' || !this.#role || !mayReceiveSpectrum(this.#role) || !modeAllowsSpectrum(this.#mode) || !channel?.open) return false;
    if (channel.bufferedAmount > spectrumBuffered) return false;
    try { channel.send(encodeMessage({ ...envelope('spectrum'), ...frame }, 'spectrum')); return true; } catch { return false; }
  }

  #send(message: HostMessage, channel: Channel = this.#options.link.reliable): boolean {
    if (this.#state === 'closed' || !channel.open) return false;
    let text: string;
    try { text = encodeMessage(message); } catch { return false; }
    if (channel.bufferedAmount > maxBuffered) { this.close('client too slow'); return false; }
    channel.send(text);
    return true;
  }

  #error(code: ErrorCode, message: string, id?: string) {
    this.#send({ ...envelope('error'), ...(id ? { id } : {}), error: { code, message } });
  }

  #reject(reason: string, code: ErrorCode = 'bad_message') {
    if (this.#clientKey) this.#options.audit?.({ type: 'rejected', clientKey: this.#clientKey, reason });
    this.#error(code, reason);
    this.close(reason);
  }

  #shutdown() {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#role = undefined;
    clearTimeout(this.#timer);
    this.#closeListeners.forEach((listener) => listener());
  }

  async #receive(raw: unknown) {
    if (this.#state === 'closed') return;
    const decoded = decodeClientMessage(raw);
    if (!decoded.ok) return this.#reject(decoded.error.message, decoded.error.code);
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
    }), message.signature);
    if (!valid) return this.#reject('bad signature', 'unauthorized');
    const role = await this.#options.authorize(this.#clientKey, this.#name);
    if (!role) return this.#reject('not a member', 'unauthorized');
    if (this.#state !== 'auth') return;
    clearTimeout(this.#timer);
    this.#role = role;
    this.#state = 'ready';
    this.#options.audit?.({ type: 'connected', clientKey: this.#clientKey });
    this.#send({ ...envelope('ready'), role: { name: role.name, permissions: [...role.permissions] } });
    this.#readyListeners.forEach((listener) => listener());
  }

  async #ready(message: ClientMessage) {
    const role = this.#role;
    if (!role) return;
    switch (message.type) {
      case 'ping': this.#send({ ...envelope('pong'), t: message.t }); return;
      case 'request': return await this.#request(role, message);
      case 'history': return await this.#history(role, message);
      case 'mode': this.#mode = message.mode; return;
      case 'lock': return this.#lock(role, message);
      case 'rtc': this.#rtcListeners.forEach((listener) => listener({ kind: message.kind, sdp: message.sdp })); return;
      default: return this.#reject('unexpected message');
    }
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
    if (this.#pending >= limits.pendingRequests) return this.#reply(id, false, { code: 'busy', message: 'too many requests' });
    const decision = decideCommand(role, command, message.params);
    if (!decision.allowed) {
      this.#options.audit?.({ type: 'denied', clientKey, command, reason: decision.reason });
      const text = { unknown_command: 'unknown command', denied: 'not permitted', invalid_params: 'invalid parameters' }[decision.reason];
      return this.#reply(id, false, { code: decision.reason, message: text });
    }
    // The lock is checked right after the role: every command that needs a control permission is serialized through it.
    const lock = this.#options.lock;
    if (lock && decision.permission.startsWith('control.') && !lock.guard(clientKey, this.#label())) {
      this.#options.audit?.({ type: 'denied', clientKey, command, reason: 'locked' });
      return this.#reply(id, false, { code: 'locked', message: 'another client holds the control lock' });
    }
    this.#options.audit?.({ type: 'request', clientKey, command });
    this.#pending++;
    try {
      const result = await this.#options.execute(command, decision.params, { clientKey, role });
      // Role may have changed or the connection closed while the command ran.
      const current = this.#role;
      if (!current || this.#state !== 'ready') return;
      if (command === 'get') {
        const filtered = filterGetResult(current, result);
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

  #lock(role: Role, message: Extract<ClientMessage, { type: 'lock' }>) {
    const { id, action } = message;
    const lock = this.#options.lock;
    const clientKey = this.#clientKey;
    const deny = () => {
      this.#options.audit?.({ type: 'denied', clientKey, command: `lock.${action}`, reason: 'denied' });
      this.#reply(id, false, { code: 'denied', message: 'not permitted' });
    };
    if (!lock || !hasControl(role) || (action === 'takeover' && !mayTakeOver(role))) return deny();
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
    this.#pending++;
    try {
      const page = await this.#options.history(kind, { before: message.before, limit: message.limit });
      const current = this.#role;
      if (!current || this.#state !== 'ready') return;
      const items = page.items.slice(0, message.limit).map((item) => filterHistoryItem(current, kind, item)).filter((item) => item !== undefined);
      this.#send({ ...envelope('history_page'), id, kind, items, ...(page.next === undefined ? {} : { next: page.next }) });
    } catch { this.#error('failed', 'history failed', id); } finally { this.#pending--; }
  }
}
