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
    let suggestedRole: BuiltinRoleId;
    if (offer.inviteId) {
      const invite = await this.invites.check(offer.inviteId);
      if (!invite) return reject('The invite is unknown, already used or expired.', offer.clientKey);
      suggestedRole = invite.role;
    } else if (member) suggestedRole = member.role;
    else return reject('This device has no invite and is not a member.', offer.clientKey);
    return {
      clientKey: offer.clientKey, name: offer.name, ...(offer.inviteId ? { inviteId: offer.inviteId } : {}),
      known: Boolean(member), suggestedRole, safetyNumber: await safetyNumber(this.hostKey, offer.clientKey), offer,
    };
  }

  /** Adds the device as a member with `role` and returns the answer code to give back to it. */
  async approve(review: PairReview, role: BuiltinRoleId): Promise<string> {
    if (!this.#enabled) throw new Error('Sharing is off.');
    if (!Object.hasOwn(builtinRoles, role)) throw new Error('Unknown role.');
    if (review.inviteId && !(await this.invites.consume(review.inviteId))) {
      this.#log({ type: 'pair_rejected', clientKey: review.clientKey, reason: 'invite already used or expired' });
      throw new Error('The invite is unknown, already used or expired.');
    }
    const { answer, link } = await acceptOffer(review.offer.offer, this.#options.peer);
    const before = await this.members.get(review.clientKey);
    const member = await this.members.put({ clientKey: review.clientKey, name: review.name, role });
    this.#log({ type: before ? 'member_updated' : 'member_added', clientKey: member.clientKey, name: member.name, detail: builtinRoles[role].name });
    for (const entry of this.#connections) if (entry.info.clientKey === member.clientKey) entry.connection.updateRole(builtinRoles[role]);
    this.#changed();
    void link.then((open) => this.attach(open, review.clientKey), () => undefined);
    return encodeSignal(answer);
  }

  /**
   * Answers offers that arrive through a signaling adapter (internet mode). The adapter checked that the offer was signed by the
   * device key it names; `lookup` says whether that key is a member of this server right now and with which role (the account
   * directory). The device is then in the local member store, and the connection still has to pass the signed handshake in
   * `attach`. Returns a function that stops listening.
   */
  serveSignaling(
    adapter: SignalingAdapter,
    lookup: (clientKey: string) => Promise<{ role: BuiltinRoleId } | undefined>,
  ): () => void {
    return adapter.listen(async (offer, from) => {
      const reject = (reason: string): never => {
        this.#log({ type: 'pair_rejected', ...(from ? { clientKey: from.clientKey } : {}), reason });
        throw new Error(reason);
      };
      if (!this.#enabled) return reject('Sharing is off.');
      if (!from) return reject('The offer is not signed by a device.');
      const entry = await lookup(from.clientKey).catch(() => undefined);
      if (!entry || !Object.hasOwn(builtinRoles, entry.role)) return reject('This device is not a member of the server.');
      const before = await this.members.get(from.clientKey);
      const member = await this.members.put({ clientKey: from.clientKey, name: from.name, role: entry.role });
      if (!before || before.role !== entry.role) {
        this.#log({ type: before ? 'role_changed' : 'member_added', clientKey: member.clientKey, name: member.name, detail: builtinRoles[entry.role].name });
      }
      for (const live of this.#connections) if (live.info.clientKey === member.clientKey) live.connection.updateRole(builtinRoles[entry.role]);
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
      link, identity: this.#options.identity,
      authorize: async (clientKey) => {
        if (!this.#enabled || clientKey !== expectedKey) return undefined;
        const member = await this.members.get(clientKey);
        if (!member) return undefined;
        entry.info.name = member.name;
        return builtinRoles[member.role];
      },
      execute: (command, params) => this.#options.command(command, params),
      audit: (event) => this.#record(event, entry.info),
    });
    entry.connection = connection;
    this.#connections.add(entry);
    connection.onReady(() => {
      entry.info.role = connection.role ?? entry.info.role;
      entry.info.since = this.#now();
      void this.members.touch(expectedKey).catch(() => undefined);
      for (const [topic, data] of this.#options.snapshot?.() ?? []) connection.publish(topic, data);
      this.#changed();
    });
    connection.onClose(() => {
      this.#connections.delete(entry);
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

  async setRole(clientKey: string, role: BuiltinRoleId): Promise<void> {
    const updated = await this.members.setRole(clientKey, role);
    if (!updated) return;
    for (const { connection, info } of this.#connections) {
      if (info.clientKey !== clientKey) continue;
      connection.updateRole(builtinRoles[role]);
      info.role = builtinRoles[role];
    }
    this.#log({ type: 'role_changed', clientKey, name: updated.name, detail: builtinRoles[role].name });
    this.#changed();
  }

  /** Closes the device's connections now, then deletes the membership, so it cannot come back. */
  async remove(clientKey: string): Promise<void> {
    this.#disconnect(clientKey, 'removed');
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

  /** Offers a spectrum snapshot: at most 10 per second, 256 bins, and only to roles with `live.spectrum`. */
  publishSpectrum(values: ArrayLike<number>, rate: number, centerHz?: number): boolean {
    const wanted = [...this.#connections].filter(({ connection }) => connection.role && hasPermission(connection.role, 'live.spectrum'));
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
    for (const { connection } of [...this.#connections]) connection.close('host closed');
  }
}

export type { MemberRecord };
export { roleIdOf };
