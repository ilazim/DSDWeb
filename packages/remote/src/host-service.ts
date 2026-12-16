// SPDX-License-Identifier: GPL-3.0-or-later
import type { Link } from './channel';
import { AuditLog } from './audit';
import { HostConnection, type AuditEntry } from './host';
import type { HostDatabase, MemberRecord } from './host-db';
import type { DirectoryEntry } from './directory';
import { safetyNumber, type Identity } from './identity';
import { ControlLock, hasControl, lockStateFor, type LockEvent } from './lock';
import { InviteStore, MembersStore } from './members';
import { builtinRoles, hasPermission, type Role } from './permissions';
import { isBuiltinRoleId, resolveMemberRole, RolesStore } from './roles';
import { decodePairOffer, type PairOffer } from './pairing';
import { acceptOffer, type PeerOptions } from './peer';
import type { Topic } from './protocol';
import { encodeSignal, type SignalingAdapter } from './signaling';
import { downsampleSpectrum, encodeSpectrum, spectrumBins } from './spectrum';

export interface HostServiceOptions {
  identity: Identity;
  db: HostDatabase;
  /** Runs a command on the decoder. Only commands the role filter allowed ever get here. */
  command(name: string, params?: Record<string, unknown>): Promise<unknown>;
  /** The latest frame of each topic, sent to a client when it joins. Filtered per role like every other frame. */
  snapshot?(): [Topic, unknown][];
  peer?: PeerOptions;
  /** The host's talkgroup names, shared read-only with clients and limited per role by the connection. */
  names?(): { id: number; name: string }[];
  /** Pages of past events or recordings. Each item is filtered for the asking role before it is sent. */
  history?(kind: 'events' | 'recordings', page: { before?: number; limit: number }): Promise<{ items: unknown[]; next?: number }>;
  /** A `HostAudio`: every connection is attached to it, so each client gets the audio its role allows. */
  audio?: { attach(connection: HostConnection): () => void };
  maxClients?: number;
  /** The shortest time between spectrum frames, in ms (default 100, i.e. 10 fps). */
  spectrumIntervalMs?: number;
  now?: () => number;
  /** How often open connections are checked against the member store and the account directory, in ms (default 30 s, at most 60 s). */
  recheckMs?: number;
  /** The control lock expires after this many ms without a control command (default 60 s). */
  lockIdleMs?: number;
}

/** A pairing request that the host has checked and not yet answered. */
export interface PairReview {
  clientKey: string;
  name: string;
  inviteId?: string;
  /** True for a device that is already a member. */
  known: boolean;
  suggestedRole: string;
  /** Set when the invite is a guest invite: the membership lasts this many seconds from approval. */
  guestSeconds?: number;
  safetyNumber: string;
  offer: PairOffer;
}

export interface ConnectedClient {
  clientKey: string;
  name: string;
  role: Role;
  since: number;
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
  readonly lock: ControlLock;
  readonly members: MembersStore;
  readonly invites: InviteStore;
  readonly audit: AuditLog;
  readonly #options: HostServiceOptions;
  readonly #connections = new Set<{ connection: HostConnection; info: ConnectedClient }>();
  readonly #listeners = new Set<() => void>();
  #directory?: DirectorySource;
  #timers: ReturnType<typeof setInterval>[] = [];
  #rechecking?: Promise<void>;
  #enabled = false;
  #lastSpectrum = 0;
  #spectrumSeq = 0;

  constructor(options: HostServiceOptions) {
    this.#options = options;
    this.roles = new RolesStore(options.db);
    this.members = new MembersStore(options.db, options.now, this.roles);
    this.lock = new ControlLock({ idleMs: options.lockIdleMs, now: options.now });
    this.lock.onEvent((event) => this.#lockEvent(event));
    this.lock.onChange(() => this.#pushLock());
    this.invites = new InviteStore(options.db, options.now);
    this.audit = new AuditLog(options.db, { now: options.now });
  }

  get hostKey() { return this.#options.identity.publicKey; }
  get enabled() { return this.#enabled; }
  get identity() { return this.#options.identity; }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #changed() { this.#listeners.forEach((listener) => listener()); }
  #log(entry: Parameters<AuditLog['add']>[0]) { void this.audit.add(entry).catch(() => undefined); }
  #now() { return (this.#options.now ?? Date.now)(); }

  clients(): ConnectedClient[] { return [...this.#connections].map(({ info }) => ({ ...info })); }

  /** Turns sharing on or off. Off closes every connection and refuses new pairings. */
  setEnabled(on: boolean) {
    if (on === this.#enabled) return;
    this.#enabled = on;
    this.#log({ type: on ? 'sharing_on' : 'sharing_off' });
    if (on) this.#startTimers(); else this.#stopTimers();
    if (!on) for (const { connection } of [...this.#connections]) connection.close('sharing off');
    this.#changed();
  }

  /**
   * Reads a pairing code from a device. The code is checked (signature, receiver, invite) and the device is shown
   * to the host. Nothing is answered and nobody is added until `approve`.
   */
  async review(code: string): Promise<PairReview> {
    const reject = (reason: string, clientKey?: string): never => {
      this.#log({ type: 'pair_rejected', reason, ...(clientKey ? { clientKey } : {}) });
      throw new Error(reason);
    };
    if (!this.#enabled) return reject('Sharing is off.');
    let offer: PairOffer;
    try { offer = await decodePairOffer(code, this.hostKey); } catch (error) { return reject(error instanceof Error ? error.message : 'Invalid pairing code.'); }
    const member = await this.members.get(offer.clientKey);
    let suggestedRole: string;
    let guestSeconds: number | undefined;
    if (offer.inviteId) {
      const invite = await this.invites.check(offer.inviteId, offer.clientKey);
      if (!invite) return reject('The invite is unknown, already used or expired.', offer.clientKey);
      if (!(await this.roles.resolve(invite.role))) return reject('The invite names a role that no longer exists.', offer.clientKey);
      suggestedRole = invite.role;
      guestSeconds = invite.guestSeconds;
    } else if (member && !this.members.expired(member)) suggestedRole = member.role;
    else return reject('This device has no invite and is not a member.', offer.clientKey);
    return {
      clientKey: offer.clientKey, name: offer.name, ...(offer.inviteId ? { inviteId: offer.inviteId } : {}),
      known: Boolean(member), suggestedRole, ...(guestSeconds ? { guestSeconds } : {}), safetyNumber: await safetyNumber(this.hostKey, offer.clientKey), offer,
    };
  }

  /** Adds the device as a member with `role` and returns the answer code to give back to it. */
  async approve(review: PairReview, role: string): Promise<string> {
    if (!this.#enabled) throw new Error('Sharing is off.');
    const resolved = await this.roles.resolve(role);
    if (!resolved) throw new Error('Unknown role.');
    const invite = review.inviteId ? await this.invites.consume(review.inviteId, review.clientKey) : undefined;
    if (review.inviteId && !invite) {
      this.#log({ type: 'pair_rejected', clientKey: review.clientKey, reason: 'invite already used or expired' });
      throw new Error('The invite is unknown, already used or expired.');
    }
    const { answer, link } = await acceptOffer(review.offer.offer, this.#options.peer);
    const before = await this.members.get(review.clientKey);
    // A guest invite ends the membership by itself; it never shortens one that has no end, and a known guest keeps their original end.
    const expiresAt = invite?.guestSeconds && (!before || before.expiresAt !== undefined)
      ? (before?.expiresAt ?? this.#now() + invite.guestSeconds * 1000) : before?.expiresAt;
    const member = await this.members.put({ clientKey: review.clientKey, name: review.name, role, ...(expiresAt === undefined ? {} : { expiresAt }) });
    this.#log({ type: before ? 'member_updated' : 'member_added', clientKey: member.clientKey, name: member.name, detail: [resolved.name, expiresAt ? 'guest' : ''].filter(Boolean).join(' · ') });
    for (const entry of this.#connections) if (entry.info.clientKey === member.clientKey) this.#applyRole(entry, resolved);
    this.#changed();
    void link.then((open) => this.attach(open, review.clientKey), () => undefined);
    return encodeSignal(answer);
  }

  /**
   * Answers offers that arrive through a signaling adapter (internet mode). The adapter checked that the offer was signed by the
   * device key it names and says which account's channel it came on. `directory` is the account directory as the host sees it: only
   * devices whose key proof verified for exactly one account with a membership in force. The offer is answered only if that
   * list has this key for the account of the channel. The device is then in the local member store (with the directory's role
   * and expiry), and the connection still has to pass the signed handshake in `attach`. Returns a function that stops listening.
   */
  serveSignaling(adapter: SignalingAdapter, directory: DirectorySource): () => void {
    this.#directory = directory;
    return adapter.listen(async (offer, from) => {
      const reject = (reason: string): never => {
        this.#log({ type: 'pair_rejected', ...(from ? { clientKey: from.clientKey } : {}), reason });
        throw new Error(reason);
      };
      if (!this.#enabled) return reject('Sharing is off.');
      if (!from) return reject('The offer is not signed by a device.');
      const entry = (await directory().catch(() => [])).find((item) => item.clientKey === from.clientKey && (!from.userId || item.userId === from.userId));
      if (!entry || (entry.expiresAt !== undefined && entry.expiresAt <= this.#now())) return reject('This device is not a member of the server.');
      const role = entry.roleDef ?? (isBuiltinRoleId(entry.role) ? builtinRoles[entry.role] : undefined);
      if (!role) return reject('This device is not a member of the server.');
      const before = await this.members.get(from.clientKey);
      const member = await this.members.put({
        clientKey: from.clientKey, name: from.name, role: entry.role, source: 'internet', userId: entry.userId,
        ...(entry.roleDef ? { roleDef: entry.roleDef } : {}), ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
      });
      if (!before || before.role !== entry.role) {
        this.#log({ type: before ? 'role_changed' : 'member_added', clientKey: member.clientKey, name: member.name, detail: role.name });
      }
      for (const live of this.#connections) if (live.info.clientKey === member.clientKey) this.#applyRole(live, role);
      this.#changed();
      const { answer, link } = await acceptOffer(offer, this.#options.peer);
      void link.then((open) => this.attach(open, from.clientKey), () => undefined);
      return answer;
    });
  }
  decline(review: PairReview) {
    this.#log({ type: 'pair_declined', clientKey: review.clientKey, name: review.name });
  }

  /**
   * Starts serving an open link. Only `expectedKey` is let in: the device that was approved. The role is read from the
   * member store at the moment the device proves its key, so a member removed in between is refused.
   */
  attach(link: Link, expectedKey: string): HostConnection | undefined {
    if (!this.#enabled || this.#connections.size >= (this.#options.maxClients ?? 10)) {
      this.#log({ type: 'rejected', clientKey: expectedKey, reason: this.#enabled ? 'too many clients' : 'sharing is off' });
      link.close();
      return undefined;
    }
    const entry = { info: { clientKey: expectedKey, name: '', role: builtinRoles.monitor, since: 0 } as ConnectedClient, connection: undefined as unknown as HostConnection };
    const connection = new HostConnection({
      link, identity: this.#options.identity, lock: this.lock,
      authorize: async (clientKey) => {
        if (!this.#enabled || clientKey !== expectedKey) return undefined;
        const member = await this.members.get(clientKey);
        if (!member || this.members.expired(member)) return undefined;
        // Internet members are checked against the directory again, so a revocation since their offer is not missed.
        if (member.source === 'internet') {
          const current = this.#directory ? (await this.#directory().catch(() => undefined))?.find((item) => item.clientKey === clientKey) : undefined;
          if (!current) return undefined;
        }
        const role = await resolveMemberRole(member, this.roles);
        if (!role) return undefined;
        entry.info.name = member.name;
        connection.setLabel(member.name);
        return role;
      },
      execute: (command, params) => this.#options.command(command, params),
      ...(this.#options.history ? { history: this.#options.history } : {}),
      audit: (event) => this.#record(event, entry.info),
    });
    entry.connection = connection;
    this.#connections.add(entry);
    this.#options.audio?.attach(connection);
    connection.onReady(() => {
      entry.info.role = connection.role ?? entry.info.role;
      entry.info.since = this.#now();
      void this.members.touch(expectedKey).catch(() => undefined);
      if (this.#options.names) connection.publishNames(this.#options.names());
      for (const [topic, data] of this.#options.snapshot?.() ?? []) connection.publish(topic, data);
      this.#pushLock();
      this.#changed();
    });
    connection.onClose(() => {
      this.#connections.delete(entry);
      this.lock.drop(expectedKey);
      void this.members.touch(expectedKey).catch(() => undefined);
      this.#changed();
    });
    return connection;
  }

  #record(event: AuditEntry, info: ConnectedClient) {
    const common = { clientKey: event.clientKey, ...(info.name ? { name: info.name } : {}) };
    switch (event.type) {
      case 'connected': case 'disconnected': this.#log({ type: event.type, ...common }); break;
      case 'rejected': this.#log({ type: 'rejected', ...common, reason: event.reason }); break;
      case 'request': this.#log({ type: 'request', ...common, command: event.command }); break;
      case 'denied': this.#log({ type: 'denied', ...common, command: event.command, reason: event.reason }); break;
    }
  }

  #applyRole(entry: { connection: HostConnection; info: ConnectedClient }, role: Role) {
    entry.connection.updateRole(role);
    entry.info.role = role;
    if (!hasControl(role)) this.lock.drop(entry.info.clientKey);
    this.#pushLock();
  }

  /** Changes a member's role to a built-in role or one of the owner's custom roles. Open connections follow at once. */
  async setRole(clientKey: string, role: string): Promise<void> {
    const resolved = await this.roles.resolve(role);
    if (!resolved) throw new Error('Unknown role.');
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

  /** Whether a member's role and membership still hold: false for an expired guest, a revoked internet member or a role that is gone. */
  async #stillMember(clientKey: string, directory?: DirectoryEntry[]): Promise<{ role: Role; member: MemberRecord } | 'expired' | 'revoked' | 'unknown'> {
    const member = await this.members.get(clientKey);
    if (!member) return 'revoked';
    if (this.members.expired(member)) return 'expired';
    if (member.source === 'internet') {
      const entry = directory?.find((item) => item.clientKey === clientKey);
      if (!entry) return 'revoked';
      if (entry.expiresAt !== undefined && entry.expiresAt <= this.#now()) return 'expired';
      const role = entry.roleDef ?? (isBuiltinRoleId(entry.role) ? builtinRoles[entry.role] : undefined);
      if (!role) return 'revoked';
      if (entry.role !== member.role || JSON.stringify(entry.roleDef) !== JSON.stringify(member.roleDef)) {
        await this.members.put({ clientKey, name: member.name, role: entry.role, source: 'internet', ...(entry.userId ? { userId: entry.userId } : {}), ...(entry.roleDef ? { roleDef: entry.roleDef } : {}), ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }) });
      }
      return { role, member };
    }
    const role = await resolveMemberRole(member, this.roles);
    return role ? { role, member } : 'unknown';
  }

  /**
   * Checks every open connection against the member store, guest expiry, custom roles and (internet mode) the account directory,
   * and closes the ones that no longer qualify. Runs on a timer while sharing is on and whenever the directory changes
   * (`directoryChanged`). A failing directory fetch keeps connections for two rounds and then closes the internet ones.
   */
  recheck(): Promise<void> {
    this.#rechecking ??= this.#recheck().finally(() => { this.#rechecking = undefined; });
    return this.#rechecking;
  }

  #directoryFailures = 0;

  async #recheck() {
    const connections = [...this.#connections];
    if (!connections.length) return;
    let directory: DirectoryEntry[] | undefined;
    let failed = false;
    if (this.#directory) {
      try { directory = await this.#directory(); this.#directoryFailures = 0; } catch { failed = true; this.#directoryFailures += 1; }
    }
    for (const entry of connections) {
      const { clientKey } = entry.info;
      const member = await this.members.get(clientKey);
      if (member?.source === 'internet' && failed) {
        if (this.#directoryFailures >= 3) { this.#log({ type: 'revoked', clientKey, name: member.name, reason: 'account directory unreachable' }); entry.connection.close('revoked'); }
        continue;
      }
      const state = await this.#stillMember(clientKey, directory);
      if (typeof state === 'string') {
        this.#log({ type: state === 'expired' ? 'guest_expired' : 'revoked', clientKey, ...(member ? { name: member.name } : {}), reason: state });
        entry.connection.close(state);
        if (member?.source === 'internet' || state === 'expired') await this.members.remove(clientKey).catch(() => undefined);
      } else if (state.role !== entry.connection.role && JSON.stringify(state.role) !== JSON.stringify(entry.connection.role)) {
        this.#applyRole(entry, state.role);
        this.#log({ type: 'role_changed', clientKey, name: state.member.name, detail: state.role.name });
      }
    }
    this.#changed();
  }

  /** Tells the host that the account directory may have changed (a member revoked, a role edited). */
  directoryChanged(): void { void this.recheck().catch(() => undefined); }

  #startTimers() {
    this.#stopTimers();
    const recheck = Math.max(1000, Math.min(this.#options.recheckMs ?? 30_000, 60_000));
    this.#timers = [
      setInterval(() => { void this.recheck().catch(() => undefined); }, recheck),
      setInterval(() => { this.lock.tick(); }, 5000),
    ];
  }

  #stopTimers() { for (const timer of this.#timers) clearInterval(timer); this.#timers = []; }

  #lockEvent(event: LockEvent) {
    const party = event.type === 'requested' ? event.requester : event.holder;
    const detail = event.type === 'taken' && event.previous ? `from ${event.previous.name}` : event.type === 'requested' && event.holder ? `held by ${event.holder.name}` : undefined;
    this.#log({ type: `lock_${event.type}`, clientKey: party.clientKey, name: party.name, ...(detail ? { detail } : {}) });
  }

  /** Sends each control-capable client the lock state it may see. */
  #pushLock() {
    const snapshot = this.lock.snapshot();
    for (const { connection, info } of this.#connections) {
      const role = connection.role;
      if (role) connection.sendLockState(lockStateFor(snapshot, info.clientKey, role));
    }
    this.#changed();
  }

  /** The owner of the host frees the lock or takes it for themselves; the audit log records it. */
  releaseLock(): boolean { return this.lock.forceRelease(); }
  /** Closes the device's connections now, then deletes the membership, so it cannot come back. */
  async remove(clientKey: string): Promise<void> {
    this.#disconnect(clientKey, 'removed');
    this.lock.drop(clientKey);
    const member = await this.members.get(clientKey);
    await this.members.remove(clientKey);
    this.#log({ type: 'member_removed', clientKey, ...(member ? { name: member.name } : {}) });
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

  /** Offers one decoder telemetry frame to every client. What a client receives is decided per role by the filter. */
  publish(topic: Topic, data: unknown) {
    for (const { connection } of this.#connections) connection.publish(topic, data);
  }

  /** Sends the current talkgroup names to every client again, after the host's lists changed. */
  publishNames() {
    const names = this.#options.names?.();
    if (names) for (const { connection } of this.#connections) connection.publishNames(names);
  }

  /** Offers a spectrum snapshot: at most 10 per second, 256 bins, and only to roles with `live.spectrum`. */
  publishSpectrum(values: ArrayLike<number>, rate: number, centerHz?: number): boolean {
    const wanted = [...this.#connections].filter(({ connection }) => connection.wantsSpectrum);
    const now = this.#now();
    if (!wanted.length || now - this.#lastSpectrum < (this.#options.spectrumIntervalMs ?? 100) || values.length < 2) return false;
    this.#lastSpectrum = now;
    const bins = encodeSpectrum(downsampleSpectrum(values, spectrumBins));
    const frame = { kind: 'spectrum', seq: this.#spectrumSeq++, ...(centerHz ? { centerHz } : {}), spanHz: rate, bins } as const;
    let sent = false;
    for (const { connection } of wanted) sent = connection.publishSpectrum(frame) || sent;
    return sent;
  }

  /** Closes every connection. */
  close() {
    this.#enabled = false;
    this.#stopTimers();
    for (const { connection } of [...this.#connections]) connection.close('host closed');
  }
}

export type { MemberRecord };
export { roleIdOf };
