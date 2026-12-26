// SPDX-License-Identifier: GPL-3.0-or-later
import type { Link } from './channel';
import { RemoteError } from './client';
import { inviteOptionsCommand, remoteInviteOptions, type ReceiverInviteIssuer } from './invite-issuance';
import { AuditLog } from './audit';
import { HostConnection, type AuditEntry, type HostOptions, type ReceiverControls } from './host';
import type { RadioNameLookup } from './filter';
import type { HostDatabase, MemberRecord } from './host-db';
import type { DirectoryEntry } from './directory';
import type { Identity } from './identity';
import { ControlLock, hasControl, lockStateFor, type LockEvent } from './lock';
import { receiverMailboxSchema } from './invite';
import { InviteStore, MembersStore } from './members';
import { builtinRoles, defaultReceiverId, hasPermission, receiverIdPattern, type Role } from './permissions';
import { isBuiltinRoleId, resolveMemberRole, RolesStore } from './roles';
import { decodePairOffer, hostedPairingId, type PairOffer } from './pairing';
import { acceptOffer, internetRtcConfig, type PeerOptions } from './peer';
import { maxReceivers, type BandwidthMode, type InputKind, type ReceiverEntry, type Topic, type UsbRecovery } from './protocol';
import { summarizePeerStats, type PeerStats } from './dashboard';
import { encodeSignal, type SignalingAdapter } from './signaling';
import type { RecordingSource } from './recordings';
import {
  downsampleConstellation, downsampleSpectrum, encodeConstellation, encodeEye, encodeSpectrum, spectrumBins, trimEye,
} from './spectrum';

interface ServiceOptions {
  identity: Identity;
  db: HostDatabase;
  controls?(receiver: string): ReceiverControls | undefined;
  /** The latest frame of each topic of a receiver, sent to a client when it joins or switches. Filtered per role like every other frame. */
  snapshot?(receiver: string): [Topic, unknown][];
  /** Peer factory and timeout for all routes; rtcConfig applies only to LAN. */
  peer?: Omit<PeerOptions, 'relayServer'>;
  /** Hosted direct-path STUN URLs. Omit for browser defaults, or pass [] for host candidates only. */
  hostedStunUrls?: readonly string[];
  /** The host's talkgroup names, shared read-only with clients and limited per role by the connection. */
  names?(): { id: number; name: string }[];
  radioNames?(receiver: string): RadioNameLookup;
  /** Pages of past events or recordings. Each item is filtered for the asking role before it is sent. */
  history?: HostOptions['history'];
  recording?: RecordingSource;
  /** A `HostAudio`: every connection is attached to it, so each client gets the audio its role allows. */
  audio?: { attach(connection: HostConnection, receiver?: string): () => void; setReceiver?(connection: HostConnection, receiver: string): void };
  /** How often each client gets a health line, in ms (default 3000). */
  healthMs?: number;
  maxClients?: number;
  /** The shortest time between spectrum frames, in ms (default 100, i.e. 10 fps). */
  spectrumIntervalMs?: number;
  now?: () => number;
  /** How often open connections are checked against the member store and the account directory, in ms (default 30 s, at most 60 s). */
  recheckMs?: number;
  /** The control lock expires after this many ms without a control command (default 60 s). */
  lockIdleMs?: number;
}

interface HostedPairing {
  attempt: string;
  inviteId: string;
  useRelay: boolean;
  signal: AbortSignal;
  active(): Promise<boolean>;
  publish(answer: string, member: MemberRecord): Promise<boolean>;
  answered(): Promise<boolean>;
  relay?(member: MemberRecord): Promise<RTCIceServer | undefined>;
}

export type HostServiceOptions = ServiceOptions & (
  /** Runs decoder commands after host validation. */
  { command(name: string, params?: Record<string, unknown>, receiver?: string): Promise<unknown>; control?: never }
  /** Runs browser controls that may need to recheck authorization across async boundaries. */
  | { control(name: string, params: Record<string, unknown> | undefined, receiver: string, stillAllowed: () => boolean): Promise<unknown>; command?: never }
);

export interface ConnectedClient {
  clientKey: string;
  name: string;
  role: Role;
  since: number;
}

/** One receiver as the host runs it: its own engine, input and state. */
export interface ReceiverInfo { id: string; name: string; input: InputKind; up: boolean; lastDecodeAt?: number; recovery?: UsbRecovery }
export interface ReceiverState { up?: boolean; input?: InputKind; resetDecode?: boolean; recovery?: UsbRecovery | null }

/** A connected client as the host dashboard shows it. */
export interface ClientDetails extends ConnectedClient {
  /** Host-only label for the invite that admitted this device. */
  inviteName?: string;
  mode: BandwidthMode;
  receiver: string;
  /** What the client measured on its side (audio concealed, total delay). */
  report?: { concealedPct: number; delayMs: number; at: number };
  /** What the host measured on the connection (candidate type, round trip, audio bitrate). */
  peer?: PeerStats;
  delaySeconds: number;
}

interface ActiveConnection {
  connection: HostConnection;
  info: ConnectedClient;
  inviteName?: string;
  inviteId?: string;
  boundInvite?: string;
  source?: 'internet';
  userId?: string;
}

const roleIdOf = (name: string): string | undefined =>
  Object.keys(builtinRoles).find((id) => builtinRoles[id as keyof typeof builtinRoles].name === name);

export type DirectorySource = () => Promise<DirectoryEntry[]>;

/**
 * The host side of remote access: it owns the members, invites and audit log, pairs new devices, and sits between the
 * decoder and every client. Nothing here trusts a client: roles come from the member store, frames go through the role filter in
 * `HostConnection`, and commands only reach the decoder after `decideCommand` allowed them.
 */
export class HostService {
  readonly roles: RolesStore;
  /** The control lock of the default receiver. Every other receiver has its own (`lockOf`). */
  readonly lock: ControlLock;
  readonly #locks = new Map<string, ControlLock>();
  readonly members: MembersStore;
  readonly invites: InviteStore;
  readonly audit: AuditLog;
  readonly #options: HostServiceOptions;
  readonly #hostedRtcConfig: RTCConfiguration;
  readonly #connections = new Set<ActiveConnection>();
  readonly #listeners = new Set<() => void>();
  readonly #receivers = new Map<string, ReceiverInfo>([[defaultReceiverId, { id: defaultReceiverId, name: 'Main receiver', input: 'none', up: false }]]);
  readonly #peerStats = new Map<HostConnection, PeerStats>();
  #throttled = false;
  #directory?: DirectorySource;
  #timers: ReturnType<typeof setInterval>[] = [];
  #rechecking?: Promise<void>;
  #enabled = false;
  #inviteIssuer?: ReceiverInviteIssuer;
  readonly #lastSpectrum = new Map<string, number>();
  #spectrumSeq = 0;

  constructor(options: HostServiceOptions) {
    const urls = options.hostedStunUrls;
    if (urls?.some((url) => !/^stuns?:[^\s]+$/i.test(url))) throw new TypeError('Hosted ICE URLs must use STUN.');
    this.#hostedRtcConfig = urls === undefined ? internetRtcConfig : { iceServers: urls.map((url) => ({ urls: url })) };
    this.#options = options;
    this.roles = new RolesStore(options.db);
    this.members = new MembersStore(options.db, options.now, this.roles);
    this.lock = this.lockOf(defaultReceiverId);
    this.invites = new InviteStore(options.db, options.now);
    this.audit = new AuditLog(options.db, { now: options.now });
  }

  /** The control lock of a receiver, made on first use. Locks are independent: holding one says nothing about another. */
  lockOf(receiver: string): ControlLock {
    let lock = this.#locks.get(receiver);
    if (!lock) {
      lock = new ControlLock({ idleMs: this.#options.lockIdleMs, now: this.#options.now });
      lock.onEvent((event) => this.#lockEvent(event, receiver));
      lock.onChange(() => this.#pushLock());
      this.#locks.set(receiver, lock);
    }
    return lock;
  }

  get hostKey() { return this.#options.identity.publicKey; }
  get enabled() { return this.#enabled; }
  get identity() { return this.#options.identity; }

  /** The local Share panel owns the live route configuration and the signing path. */
  setInviteIssuer(issuer: ReceiverInviteIssuer): () => void {
    this.#inviteIssuer = issuer;
    return () => { if (this.#inviteIssuer === issuer) this.#inviteIssuer = undefined; };
  }

  async #ownerInviteRequest(clientKey: string, command: string, params: unknown, stillConnected: () => boolean) {
    const issuer = this.#inviteIssuer;
    if (!issuer) throw new RemoteError('unknown_command', 'Receiver invite issuance is not enabled on this host.');
    const authorized = async () => {
      // Only the built-in Owner explicitly granted by this receiver's local owner can issue. Legacy directory roles and
      // custom roles with Manage members are not authority to sign unified invitations for this host.
      const member = await this.members.get(clientKey);
      if (!member?.receiverInvite || member.source || member.role !== 'owner' || !member.inviteId || this.members.expired(member)) return false;
      if (await this.members.isBanned(clientKey) || !await this.invites.check(member.inviteId, clientKey)) return false;
      const latest = await this.members.get(clientKey);
      return Boolean(this.#enabled && this.#inviteIssuer === issuer && stillConnected() && latest?.receiverInvite
        && !latest.source && latest.role === 'owner' && latest.inviteId === member.inviteId && !this.members.expired(latest));
    };
    if (!await authorized()) throw new RemoteError('denied', 'Only this receiver’s Owner can issue invites.');
    if (command === inviteOptionsCommand) {
      if (params !== undefined) throw new RemoteError('invalid_params', 'Invalid invite options request.');
      return issuer.routes;
    }
    const options = remoteInviteOptions.safeParse(params);
    if (!options.success) throw new RemoteError('invalid_params', 'Choose a non-owner role and valid invite limits.');
    this.#log({ type: 'request', clientKey, command });
    return issuer.issue(options.data, authorized);
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #changed() { this.#listeners.forEach((listener) => listener()); }
  #log(entry: Parameters<AuditLog['add']>[0]) { void this.audit.add(entry).catch(() => undefined); }
  #now() { return (this.#options.now ?? Date.now)(); }

  clients(): ConnectedClient[] { return [...this.#connections].map(({ info }) => ({ ...info })); }

  /** Connected clients with their last sampled connection statistics. */
  clientDetails(): ClientDetails[] {
    return [...this.#connections].filter(({ connection }) => connection.ready).map(({ connection, info, inviteName }) => {
      const peer = this.#peerStats.get(connection);
      const report = connection.report;
      return { ...info, mode: connection.mode, receiver: connection.receiver, delaySeconds: connection.role?.delaySeconds ?? 0,
        ...(inviteName ? { inviteName } : {}), ...(report ? { report } : {}), ...(peer ? { peer } : {}) };
    });
  }

  /** Whether this directory account has a connection that completed the device handshake. */
  accountOnline(userId: string): boolean {
    return [...this.#connections].some((entry) => entry.connection.ready && entry.source === 'internet' && entry.userId === userId);
  }

  /** Reads the WebRTC statistics of every connection (candidate type, round trip, audio bitrate). */
  async refreshPeerStats(): Promise<void> {
    await Promise.all([...this.#connections].map(async ({ connection }) => {
      const peer = connection.peer;
      if (!peer) return;
      try {
        const report = await peer.getStats();
        if (connection.ready) this.#peerStats.set(connection, summarizePeerStats(report, this.#peerStats.get(connection), this.#now()));
      } catch { /* A closing connection has no statistics. */ }
    }));
  }

  /** The receivers of this host. A host starts with one, main, with no input. */
  receivers(): ReceiverInfo[] { return [...this.#receivers.values()].map((info) => ({ ...info })); }

  /** Adds a receiver (a dongle or bridge with its own engine) or updates its name and input. */
  setReceiver(info: ReceiverInfo) {
    if (!receiverIdPattern.test(info.id)) throw new TypeError('Invalid receiver id.');
    const before = this.#receivers.get(info.id);
    if (!before && this.#receivers.size >= maxReceivers) throw new RangeError('Too many receivers.');
    this.#receivers.set(info.id, { ...info, name: info.name.slice(0, 64) });
    this.#receiversChanged();
  }

  /** Marks a receiver up or down or changes its input, and tells its clients. */
  receiverState(id: string, state: ReceiverState) {
    const info = this.#receivers.get(id);
    if (!info) return;
    if (state.up !== undefined) info.up = state.up;
    if (state.input) info.input = state.input;
    if (state.resetDecode) delete info.lastDecodeAt;
    if (state.recovery === null) delete info.recovery;
    else if (state.recovery !== undefined) info.recovery = state.recovery;
    for (const { connection } of this.#connections) connection.sendReceivers();
    this.refreshReceiverControls(id);
    this.#changed();
  }

  refreshReceiverControls(id: string) { this.#sendHealth(id); }

  /** Records that a receiver's decoder produced a call or event just now. Cheap: nothing is sent until the next health line. */
  noteDecode(id: string) {
    const info = this.#receivers.get(id);
    if (info) info.lastDecodeAt = this.#now();
  }

  /** Removes a receiver. Its clients go back to the default one, which cannot be removed. */
  removeReceiver(id: string) {
    if (id === defaultReceiverId || !this.#receivers.delete(id)) return;
    this.#receiversChanged();
    this.#locks.delete(id);
    this.#lastSpectrum.delete(id);
  }

  #receiversChanged() {
    for (const { connection } of this.#connections) connection.recheckReceiver();
    this.#changed();
  }

  #entries(): ReceiverEntry[] { return this.receivers().map(({ id, name, input, up }) => ({ id, name, input, up })); }

  /** Whether the host tab is running its timers late (hidden tab). Sent to clients in the health line. */
  setThrottled(throttled: boolean) {
    if (throttled === this.#throttled) return;
    this.#throttled = throttled;
    this.#sendHealth();
  }

  #sendHealth(only?: string) {
    const now = this.#now();
    for (const { connection } of this.#connections) {
      if (only && connection.receiver !== only) continue;
      const info = this.#receivers.get(connection.receiver);
      if (!info) continue;
      connection.publishHealth({ name: info.name, up: info.up, input: info.input, controls: this.#options.controls?.(info.id),
        ...(info.recovery && { recovery: info.recovery }),
        ...(info.lastDecodeAt === undefined ? {} : { lastDecodeAgoMs: Math.min(31 * 86_400_000, Math.max(0, Math.round(now - info.lastDecodeAt))) }),
        ...(this.#throttled ? { throttled: true } : {}) });
    }
  }

  /** Turns sharing on or off. Off closes every connection and refuses new pairings. */
  setEnabled(on: boolean) {
    if (on === this.#enabled) return;
    this.#enabled = on;
    this.#log({ type: on ? 'sharing_on' : 'sharing_off' });
    if (on) this.#startTimers(); else this.#stopTimers();
    if (!on) for (const { connection } of [...this.#connections]) connection.close('sharing off');
    this.#changed();
  }

  /** Checks the signed request, admits the device under the invite's role, and returns an answer to the bridge. */
  answerLanInvite(code: string): Promise<string> {
    return this.#answerReceiverInvite(code);
  }

  /** The hosted mailbox forwards the signed offer; it does not assign a role or spend an invite. */
  answerHostedInvite(code: string, mailbox: string, pairing: HostedPairing): Promise<string> {
    return this.#answerReceiverInvite(code, { ...pairing, mailbox });
  }

  #hostedPeer(relayServer?: RTCIceServer): PeerOptions {
    return { ...this.#options.peer, rtcConfig: this.#hostedRtcConfig, relayServer };
  }

  async #answerReceiverInvite(code: string, pairing?: HostedPairing & { mailbox: string }): Promise<string> {
    const reject = (reason: string, clientKey?: string): never => {
      this.#log({ type: 'pair_rejected', reason, ...(clientKey ? { clientKey } : {}) });
      throw new Error(reason);
    };
    if (!this.#enabled) return reject('Sharing is off.');
    const relay = pairing?.useRelay ? pairing.relay : undefined;
    if (pairing?.useRelay && !relay) return reject('Hosted relay is not enabled.');
    pairing?.signal.throwIfAborted();
    let offer: PairOffer;
    try { offer = await decodePairOffer(code, this.hostKey); } catch (error) { return reject(error instanceof Error ? error.message : 'Invalid pairing code.'); }
    if (!this.#enabled) return reject('Sharing is off.', offer.clientKey);
    const { clientKey, name } = offer;
    const inviteId = pairing?.inviteId ?? offer.inviteId;
    if (pairing) {
      if (!receiverMailboxSchema.safeParse(pairing.mailbox).success) return reject('The hosted offer has no receiver invite.', clientKey);
      const expected = await hostedPairingId(pairing.inviteId, pairing.mailbox, pairing.attempt, pairing.useRelay);
      if (offer.inviteId !== expected) return reject('The pairing code does not match this attempt.', clientKey);
      if (!await pairing.active()) throw new Error('The connection attempt ended.');
      pairing.signal.throwIfAborted();
      if (!this.#enabled) return reject('Sharing is off.', clientKey);
    }
    const admission = pairing ? this.members.admitHostedInvite(clientKey, name, pairing.inviteId, pairing.mailbox, pairing.useRelay)
      : this.members.admitLan(clientKey, name, inviteId);
    const { member, changed } = await admission.catch((error: unknown) =>
      reject(error instanceof Error ? error.message : 'The device could not join.', offer.clientKey));
    if (changed) {
      const role = await this.roles.resolve(member.role);
      this.#log({ type: 'member_added', clientKey: member.clientKey, name: member.name, detail: role?.name ?? member.role });
      const invite = member.inviteId ? await this.invites.get(member.inviteId) : undefined;
      if (role) for (const entry of this.#connections) if (entry.connection.ready && !entry.source && entry.info.clientKey === member.clientKey) {
        this.#applyMembership(entry, member, invite?.inviteName);
        this.#applyRole(entry, role);
      }
      this.#changed();
    }
    let relayServer: RTCIceServer | undefined;
    if (relay) {
      const latest = await this.members.get(clientKey);
      if (!latest || latest.inviteId !== inviteId || typeof await this.#stillMember(latest) === 'string') return reject('Access ended.', clientKey);
      relayServer = await relay(latest);
    }
    pairing?.signal.throwIfAborted();
    if (!this.#enabled) return reject('Sharing is off.', offer.clientKey);
    const peer = pairing ? this.#hostedPeer(relayServer) : this.#options.peer;
    const { answer, link, cancel } = await acceptOffer(offer.offer, peer);
    const expectedInvite = member.receiverInvite ? member.inviteId : undefined;
    try {
      const description = await encodeSignal(answer);
      if (pairing) {
        const latest = await this.members.get(clientKey);
        pairing.signal.throwIfAborted();
        if (!this.#enabled || !latest || latest.inviteId !== inviteId || typeof await this.#stillMember(latest) === 'string'
          || !await pairing.publish(description, latest)) throw new Error('The connection attempt ended.');
      }
      void link.then(async (open) => {
        if (pairing && (!await pairing.answered().catch(() => false) || pairing.signal.aborted)) open.close();
        else this.attach(open, clientKey, undefined, expectedInvite);
      }, () => undefined);
      return description;
    } catch (error) { cancel(); throw error; }
  }

  /**
   * Answers offers that arrive through a signaling adapter (internet mode). The adapter checked that the offer was signed by the
   * device key it names and says which account channel or invite grant it came from. The offer is answered only if `directory`
   * has that key for the signaling sender. The device is then in the local member store (with the directory's role
   * and expiry), and the connection still has to pass the signed handshake in `attach`. The optional TURN lookup runs only
   * after the offer is admitted. Returns a function that stops listening.
   */
  serveSignaling(adapter: SignalingAdapter, directory: DirectorySource,
    relay?: (entry: DirectoryEntry, signal: AbortSignal) => Promise<RTCIceServer | undefined>): () => void {
    this.#directory = directory;
    const controller = new AbortController();
    const { signal } = controller;
    const stop = adapter.listen(async (offer, from) => {
      const reject = (reason: string): never => {
        this.#log({ type: 'pair_rejected', ...(from ? { clientKey: from.clientKey } : {}), reason });
        throw new Error(reason);
      };
      if (!this.#enabled) return reject('Sharing is off.');
      if (!from) return reject('The offer is not signed by a device.');
      const entry = (await directory().catch(() => [])).find((item) => item.clientKey === from.clientKey && (!from.userId || item.userId === from.userId));
      if (!entry || (entry.expiresAt !== undefined && entry.expiresAt <= this.#now())) return reject('This device is not a member of the server.');
      if (await this.members.isBanned(entry.clientKey, entry.userId)) return reject('This account or device is banned by the host.');
      const role = entry.roleDef ?? (isBuiltinRoleId(entry.role) ? builtinRoles[entry.role] : undefined);
      if (!role) return reject('This device is not a member of the server.');
      const before = await this.members.get(from.clientKey);
      const member = await this.members.put({
        ...entry, name: from.name, source: 'internet',
      });
      if (!before || before.role !== entry.role) {
        this.#log({ type: before ? 'role_changed' : 'member_added', clientKey: member.clientKey, name: member.name, detail: role.name });
      }
      for (const live of this.#connections) if (live.connection.ready && live.source === 'internet'
        && live.userId === entry.userId && live.info.clientKey === member.clientKey) {
        this.#applyMembership(live, member, member.inviteName);
        this.#applyRole(live, role);
      }
      this.#changed();
      const relayServer = relay ? await relay(entry, signal) : undefined;
      signal.throwIfAborted();
      if (!this.#enabled) return reject('Sharing is off.');
      const { answer, link, cancel } = await acceptOffer(offer, this.#hostedPeer(relayServer));
      try {
        // ICE gathering can take seconds; don't release the host's candidates if access ended meanwhile.
        const latest = (await directory()).find((item) => item.clientKey === entry.clientKey && item.userId === entry.userId);
        const banned = await this.members.isBanned(entry.clientKey, entry.userId);
        signal.throwIfAborted();
        if (!this.#enabled || !latest || banned || (latest.expiresAt !== undefined && latest.expiresAt <= this.#now())) return reject('Access ended.');
      } catch (failure) { cancel(); throw failure; }
      void link.then((open) => {
        if (!signal.aborted) this.attach(open, from.clientKey, entry.userId);
        else open.close();
      }, () => undefined);
      return answer;
    });
    return () => { controller.abort(); stop(); };
  }
  /**
   * Starts serving an open link. Only `expectedKey` is let in: the device that was approved. The role is read from the
   * member store at the moment the device proves its key, so a member removed in between is refused.
   */
  attach(link: Link, expectedKey: string, expectedUserId?: string, expectedInvite?: string): HostConnection | undefined {
    if (!this.#enabled || this.#connections.size >= (this.#options.maxClients ?? 10)) {
      this.#log({ type: 'rejected', clientKey: expectedKey, reason: this.#enabled ? 'too many clients' : 'sharing is off' });
      link.close();
      return undefined;
    }
    const entry: ActiveConnection = {
      info: { clientKey: expectedKey, name: '', role: builtinRoles.monitor, since: 0 }, connection: undefined as unknown as HostConnection,
      boundInvite: expectedInvite,
    };
    const connection = new HostConnection({
      link, identity: this.#options.identity, lock: this.lock, lockFor: (receiver) => this.lockOf(receiver),
      receivers: { defaultId: defaultReceiverId, list: () => this.#entries() },
      authorize: async (clientKey) => {
        if (!this.#enabled || clientKey !== expectedKey) return undefined;
        const member = await this.members.get(clientKey);
        if (!member || this.members.expired(member) || (expectedUserId && member.userId !== expectedUserId)
          || (expectedInvite && (!member.receiverInvite || member.inviteId !== expectedInvite))) return undefined;
        // A revoke racing the async invite and role checks must also close this pending handshake.
        entry.inviteId = member.inviteId;
        entry.boundInvite = member.boundInvite ? member.inviteId : undefined;
        entry.source = member.source;
        // An internet membership may have been revoked or changed since its offer was answered.
        const directory = member.source === 'internet' ? await this.#directory?.().catch(() => undefined) : undefined;
        const state = await this.#stillMember(member, directory);
        if (typeof state === 'string') return undefined;
        this.#applyMembership(entry, state.member, state.inviteName);
        return state.role;
      },
      now: this.#options.now,
      onAccessExpired: () => {
        this.#log({ type: entry.inviteId ? 'invite_expired' : 'guest_expired', clientKey: expectedKey, name: entry.info.name, reason: 'expired' });
        void this.members.removeExpired(expectedKey).catch(() => undefined);
      },
      execute: (command, params, { receiver, stillAllowed }) => this.#options.control
        ? this.#options.control(command, params, receiver, stillAllowed)
        : receiver === defaultReceiverId ? this.#options.command(command, params) : this.#options.command(command, params, receiver),
      inviteRequest: (command, params, stillConnected) => this.#ownerInviteRequest(expectedKey, command, params, stillConnected),
      ...(this.#options.history ? { history: this.#options.history } : {}),
      recording: this.#options.recording,
      radioNames: this.#options.radioNames,
      audit: (event) => this.#record(event, entry.info),
    });
    entry.connection = connection;
    this.#connections.add(entry);
    this.#options.audio?.attach(connection, defaultReceiverId);
    connection.onReceiver((id) => {
      this.#dropUnusedLocks(expectedKey);
      this.#options.audio?.setReceiver?.(connection, id);
      this.#sendSnapshot(connection);
      this.#sendHealth(id);
      this.#pushLock();
    });
    connection.onModeChange((mode) => {
      if (mode === 'audio') return;
      this.#sendNames(connection);
      this.#sendSnapshot(connection);
    });
    connection.onReceivePreferences(() => this.#sendSnapshot(connection, 'call'));
    connection.onReady(() => {
      entry.info.role = connection.role ?? entry.info.role;
      entry.info.since = this.#now();
      void this.members.touch(expectedKey).catch(() => undefined);
      this.#sendNames(connection);
      this.#sendSnapshot(connection);
      this.#sendHealth(connection.receiver);
      this.#pushLock();
      this.#changed();
    });
    connection.onClose(() => {
      this.#connections.delete(entry);
      this.#peerStats.delete(connection);
      this.#dropUnusedLocks(expectedKey);
      void this.members.touch(expectedKey).catch(() => undefined);
      this.#changed();
    });
    return connection;
  }

  #sendSnapshot(connection: HostConnection, only?: Topic) {
    for (const [topic, data] of this.#options.snapshot?.(connection.receiver) ?? []) {
      if (only === undefined || topic === only) connection.publish(topic, data);
    }
  }

  #sendNames(connection: HostConnection) {
    if (this.#options.names) connection.publishNames(this.#options.names());
  }

  #dropUnusedLocks(clientKey: string) {
    for (const [receiver, lock] of this.#locks) {
      const stillUsing = [...this.#connections].some(({ connection }) => connection.ready && connection.clientKey === clientKey
        && connection.receiver === receiver && connection.role && hasControl(connection.role));
      if (!stillUsing) lock.drop(clientKey);
    }
  }

  #record(event: AuditEntry, info: ConnectedClient) {
    const common = { clientKey: event.clientKey, ...(info.name ? { name: info.name } : {}) };
    switch (event.type) {
      case 'connected': case 'disconnected': this.#log({ type: event.type, ...common }); break;
      case 'rejected': this.#log({ type: 'rejected', ...common, reason: event.reason }); break;
      case 'request': this.#log({ type: 'request', ...common, command: event.command }); break;
      case 'denied': this.#log({ type: 'denied', ...common, command: event.command, reason: event.reason }); break;
      case 'receiver': this.#log({ type: 'receiver', ...common, detail: event.receiver }); break;
    }
  }

  #applyRole(entry: { connection: HostConnection; info: ConnectedClient }, role: Role) {
    entry.connection.updateRole(role);
    this.#sendNames(entry.connection);
    this.#sendSnapshot(entry.connection);
    entry.info.role = role;
    this.#dropUnusedLocks(entry.info.clientKey);
    this.#sendHealth(entry.connection.receiver);
    this.#pushLock();
  }

  #applyMembership(entry: ActiveConnection, member: MemberRecord, inviteName?: string) {
    entry.info.name = member.name;
    entry.connection.setLabel(member.name);
    entry.inviteName = inviteName;
    entry.inviteId = member.inviteId;
    entry.boundInvite = member.boundInvite ? member.inviteId : undefined;
    entry.source = member.source;
    entry.userId = member.userId;
    entry.connection.setAccessDeadline(member.expiresAt);
  }

  /** Changes a member's role to a built-in role or one of the owner's custom roles. Open connections follow at once. */
  async setRole(clientKey: string, role: string): Promise<void> {
    const resolved = await this.roles.resolve(role);
    if (!resolved) throw new Error('Unknown role.');
    if ((await this.members.get(clientKey))?.source === 'internet') throw new Error('Internet roles are assigned in Internet sharing.');
    const updated = await this.members.setRole(clientKey, role);
    if (!updated) return;
    for (const entry of this.#connections) if (entry.info.clientKey === clientKey) this.#applyRole(entry, resolved);
    this.#log({ type: 'role_changed', clientKey, name: updated.name, detail: resolved.name });
    this.#changed();
  }

  /**
   * Saves a custom role and applies it to every open connection that uses it. Also the way to edit one: the role the connected
   * members hold changes while they are connected.
   */
  async saveRole(id: string, value: unknown): Promise<void> {
    const role = await this.roles.put(id, value);
    for (const member of await this.members.list()) {
      if (member.role !== id || member.source === 'internet') continue;
      for (const entry of this.#connections) if (entry.info.clientKey === member.clientKey) this.#applyRole(entry, role);
    }
    this.#log({ type: 'role_saved', detail: `${role.name} (${id})` });
    this.#changed();
  }

  async deleteRole(id: string): Promise<void> {
    const removed = await this.roles.remove(id);
    if (removed) { this.#log({ type: 'role_deleted', detail: id }); this.#changed(); }
  }

  /** Resolve the current role, or the reason the membership no longer qualifies. */
  async #stillMember(member?: MemberRecord, directory?: DirectoryEntry[]): Promise<
    { role: Role; member: MemberRecord; inviteName?: string } | 'expired' | 'revoked' | 'unknown'
  > {
    if (!member) return 'revoked';
    if (this.members.expired(member)) return 'expired';
    if (member.source === 'internet') {
      const { clientKey, userId, name } = member;
      const entry = directory?.find((item) => item.clientKey === clientKey && item.userId === userId);
      if (!entry) return 'revoked';
      if (entry.expiresAt !== undefined && entry.expiresAt <= this.#now()) return 'expired';
      const role = entry.roleDef ?? (isBuiltinRoleId(entry.role) ? builtinRoles[entry.role] : undefined);
      if (!role) return 'revoked';
      if (entry.role !== member.role || entry.expiresAt !== member.expiresAt || entry.inviteId !== member.inviteId
        || entry.inviteName !== member.inviteName || JSON.stringify(entry.roleDef) !== JSON.stringify(member.roleDef)) {
        member = await this.members.put({ ...entry, name, source: 'internet' });
      }
      return { role, member, ...(entry.inviteName ? { inviteName: entry.inviteName } : {}) };
    }
    const invite = member.inviteId ? await this.invites.get(member.inviteId) : undefined;
    if (member.boundInvite && !invite) return 'revoked';
    const role = await resolveMemberRole(member, this.roles);
    return role ? { role, member, ...(invite?.inviteName ? { inviteName: invite.inviteName } : {}) } : 'unknown';
  }

  /**
   * Checks every open connection against the member store, access expiry, custom roles and (internet mode) the account directory,
   * and closes the ones that no longer qualify. Runs on a timer while sharing is on and whenever the directory changes
   * (`directoryChanged`). If the directory fetch fails, internet members whose access has not expired get two retry rounds.
   */
  recheck(): Promise<void> {
    this.#rechecking ??= this.#recheck().finally(() => { this.#rechecking = undefined; });
    return this.#rechecking;
  }

  #directoryFailures = 0;

  async #recheck() {
    const connections = [...this.#connections].filter(({ connection }) => connection.ready);
    if (!connections.length) return;
    let directory: DirectoryEntry[] | undefined;
    let failed = false;
    if (this.#directory && connections.some(({ source }) => source === 'internet')) {
      try { directory = await this.#directory(); this.#directoryFailures = 0; } catch { failed = true; this.#directoryFailures += 1; }
    }
    for (const entry of connections) {
      const { clientKey } = entry.info;
      const member = await this.members.get(clientKey);
      if (!this.#connections.has(entry)) continue;
      if (member && entry.source === 'internet' && (member.source !== 'internet' || entry.userId !== member.userId)) {
        this.#log({ type: 'revoked', clientKey, name: entry.info.name, reason: 'membership changed' });
        entry.connection.close('revoked');
        continue;
      }
      if (member?.source === 'internet' && failed && !this.members.expired(member)) {
        if (this.#directoryFailures >= 3) { this.#log({ type: 'revoked', clientKey, name: member.name, reason: 'account directory unreachable' }); entry.connection.close('directory unreachable'); }
        continue;
      }
      const state = await this.#stillMember(member, directory);
      if (!this.#connections.has(entry)) continue;
      if (typeof state === 'string') {
        const type = state === 'expired' ? (member?.inviteId ? 'invite_expired' : 'guest_expired') : 'revoked';
        this.#log({ type, clientKey, ...(member ? { name: member.name } : {}), reason: state });
        entry.connection.close(state);
        if (state === 'expired') await this.members.removeExpired(clientKey).catch(() => undefined);
        else if (member?.source === 'internet') await this.members.remove(clientKey).catch(() => undefined);
      } else {
        const { role } = state;
        this.#applyMembership(entry, state.member, state.inviteName);
        if (role !== entry.connection.role && JSON.stringify(role) !== JSON.stringify(entry.connection.role)) {
          this.#applyRole(entry, role);
          this.#log({ type: 'role_changed', clientKey, name: state.member.name, detail: role.name });
        }
      }
    }
    this.#changed();
  }

  /** Tells the host that the account directory may have changed (a member revoked, a role edited). */
  directoryChanged(): void { void this.recheck().catch(() => undefined); }

  /** Stops new redemptions and closes sessions bound to this local invite across all routes. */
  async revokeReceiverInvite(id: string): Promise<void> {
    if (!await this.invites.remove(id)) return;
    this.#closeInviteConnections((entry) => entry.boundInvite === id);
    this.#changed();
  }

  revokeLanInvite(id: string): Promise<void> { return this.revokeReceiverInvite(id); }

  /** Called once the owner has deleted an internet invite and its grants. */
  async disconnectInternetInvite(id: string): Promise<void> {
    this.#closeInviteConnections((entry) => entry.inviteId === id && entry.source === 'internet');
    await this.members.removeInternetInvite(id);
    this.#changed();
  }

  #closeInviteConnections(matches: (entry: ActiveConnection) => boolean) {
    for (const entry of this.#connections) {
      if (!matches(entry)) continue;
      this.#log({ type: 'revoked', clientKey: entry.info.clientKey, name: entry.info.name, reason: 'invite revoked' });
      entry.connection.close('revoked');
    }
  }

  #startTimers() {
    this.#stopTimers();
    const recheck = Math.max(1000, Math.min(this.#options.recheckMs ?? 30_000, 60_000));
    this.#timers = [
      setInterval(() => { void this.recheck().catch(() => undefined); }, recheck),
      setInterval(() => { for (const lock of this.#locks.values()) lock.tick(); }, 5000),
      setInterval(() => { this.#sendHealth(); }, Math.max(500, this.#options.healthMs ?? 3000)),
    ];
  }

  #stopTimers() { for (const timer of this.#timers) clearInterval(timer); this.#timers = []; }

  #lockEvent(event: LockEvent, receiver = defaultReceiverId) {
    const party = event.type === 'requested' ? event.requester : event.holder;
    const detail = event.type === 'taken' && event.previous ? `from ${event.previous.name}` : event.type === 'requested' && event.holder ? `held by ${event.holder.name}` : undefined;
    const where = this.#locks.size > 1 ? [`receiver ${receiver}`, detail].filter(Boolean).join(' · ') : detail;
    this.#log({ type: `lock_${event.type}`, clientKey: party.clientKey, name: party.name, ...(where ? { detail: where } : {}) });
  }

  /** Sends each control-capable client the state of the lock of the receiver it is on. */
  #pushLock() {
    const snapshots = new Map<string, ReturnType<ControlLock['snapshot']>>();
    for (const { connection, info } of this.#connections) {
      const role = connection.role;
      if (!role) continue;
      const receiver = connection.receiver;
      if (!snapshots.has(receiver)) snapshots.set(receiver, this.lockOf(receiver).snapshot());
      connection.sendLockState(lockStateFor(snapshots.get(receiver)!, info.clientKey, role));
    }
    this.#changed();
  }

  /** The owner of the host frees the lock of a receiver (the default one unless named) or takes it for themselves; the audit log records it. */
  releaseLock(receiver = defaultReceiverId): boolean { return this.lockOf(receiver).forceRelease(); }
  /** Closes the device's connections now, then deletes the membership, so it cannot come back. */
  async remove(clientKey: string): Promise<void> {
    this.#disconnect(clientKey, 'removed');
    for (const lock of this.#locks.values()) lock.drop(clientKey);
    const member = await this.members.get(clientKey);
    await this.members.remove(clientKey);
    this.#log({ type: 'member_removed', clientKey, ...(member ? { name: member.name } : {}) });
    this.#changed();
  }

  async ban(clientKey: string): Promise<void> {
    const { ban, affected } = await this.members.ban(clientKey);
    for (const key of affected) {
      this.#disconnect(key, 'banned');
      for (const lock of this.#locks.values()) lock.drop(key);
    }
    this.#log({ type: 'member_banned', clientKey, name: ban.name, detail: ban.userId ? 'Account' : 'Device' });
    this.#changed();
  }

  async unban(id: string): Promise<void> {
    const ban = (await this.members.bans()).find((row) => row.id === id);
    if (!ban) return;
    await this.members.unban(id);
    this.#log({ type: 'member_unbanned', clientKey: ban.clientKey, name: ban.name });
    this.#changed();
  }

  /** Closes a client's connections without removing the member. */
  disconnect(clientKey: string) {
    if (this.#disconnect(clientKey, 'disconnected by host')) this.#log({ type: 'kicked', clientKey });
  }

  #disconnect(clientKey: string, reason: string): boolean {
    let closed = false;
    for (const { connection, info } of [...this.#connections]) {
      if (info.clientKey !== clientKey) continue;
      connection.close(reason);
      closed = true;
    }
    return closed;
  }

  /** Offers one decoder telemetry frame to the clients of a receiver. What a client receives is decided per role by the filter. */
  publish(topic: Topic, data: unknown, receiver = defaultReceiverId) {
    for (const { connection } of this.#connections) if (connection.receiver === receiver) connection.publish(topic, data);
  }

  /** Sends the current talkgroup names to every client again, after the host's lists changed. */
  publishNames() {
    const names = this.#options.names?.();
    if (names) for (const { connection } of this.#connections) connection.publishNames(names);
  }

  /** Offers a spectrum snapshot: at most 10 per second, 256 bins, and only to roles with `live.spectrum`. */
  publishSpectrum(values: ArrayLike<number>, rate: number, centerHz?: number, receiver = defaultReceiverId): boolean {
    return this.publishPlots({ spectrum: values, rate }, centerHz, receiver);
  }

  /**
   * Offers one decoder visual snapshot: the spectrum row (clients scroll it into the waterfall),
   * the constellation and the eye diagram, each bounded and peak-scaled. At most 10 snapshots a
   * second per receiver, and only to clients whose role has `live.spectrum` in full bandwidth
   * mode (`wantsSpectrum`); in low or audio mode nothing plot-related is sent at all.
   */
  publishPlots(snapshot: {
    spectrum: ArrayLike<number>; rate: number;
    constellation?: ArrayLike<number>; eye?: ArrayLike<number>; samplesPerSymbol?: number;
  }, centerHz?: number, receiver = defaultReceiverId): boolean {
    const wanted = [...this.#connections].filter(({ connection }) => connection.receiver === receiver && connection.wantsSpectrum);
    const now = this.#now();
    const hasSpectrum = snapshot.spectrum.length > 1;
    const anySignal = (values: ArrayLike<number> | undefined) => {
      if (!values) return false;
      for (let at = 0; at < values.length; at++) if (Number.isFinite(values[at]) && values[at] !== 0) return true;
      return false;
    };
    const constellation = snapshot.constellation && snapshot.constellation.length > 1 && anySignal(snapshot.constellation)
      ? snapshot.constellation : undefined;
    const sps = snapshot.samplesPerSymbol ?? 0;
    const eye = snapshot.eye && sps > 0 && snapshot.eye.length > 2 * sps && anySignal(snapshot.eye) ? snapshot.eye : undefined;
    if (!wanted.length || (!hasSpectrum && !constellation && !eye)
      || now - (this.#lastSpectrum.get(receiver) ?? -Infinity) < (this.#options.spectrumIntervalMs ?? 100)) return false;
    this.#lastSpectrum.set(receiver, now);
    const seq = this.#spectrumSeq++;
    const frames: Parameters<HostConnection['publishSpectrum']>[0][] = [];
    if (hasSpectrum) {
      frames.push({ kind: 'spectrum', seq, ...(centerHz ? { centerHz } : {}), spanHz: snapshot.rate,
        bins: encodeSpectrum(downsampleSpectrum(snapshot.spectrum, spectrumBins)) });
    }
    if (constellation) {
      frames.push({ kind: 'constellation', seq, bins: encodeConstellation(downsampleConstellation(constellation)) });
    }
    if (eye) {
      frames.push({ kind: 'eye', seq, samplesPerSymbol: sps, bins: encodeEye(trimEye(eye)) });
    }
    let sent = false;
    for (const connectionFrame of frames) {
      for (const { connection } of wanted) sent = connection.publishSpectrum(connectionFrame) || sent;
    }
    return sent;
  }

  /** Closes every connection. */
  close() {
    this.#enabled = false;
    this.#stopTimers();
    for (const { connection } of [...this.#connections]) connection.close('host closed');
    this.#changed();
  }
}

export type { MemberRecord, PeerStats };
export { roleIdOf };
