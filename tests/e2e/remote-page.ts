// SPDX-License-Identifier: GPL-3.0-or-later
import {
  acceptOffer, builtinRoles, ClientConnection, createClientOffer, decodeSignal, encodeSignal, generateIdentity, HostConnection,
  ManualSignaling, RemoteError, type AuditEntry, type BuiltinRoleId, type Identity, type Topic,
} from '../../packages/remote/src/index';

let hostIdentity: Identity;
const members = new Map<string, BuiltinRoleId>();
const connections: HostConnection[] = [];
const executed: { command: string; params: unknown }[] = [];
const audit: AuditEntry[] = [];

const host = {
  async init() {
    hostIdentity = await generateIdentity();
    return hostIdentity.publicKey;
  },
  addMember(clientKey: string, role: BuiltinRoleId) { members.set(clientKey, role); },
  /** Takes the client's offer code, returns the answer code, and keeps the connection once it opens. */
  async accept(offerCode: string) {
    const signaling = new ManualSignaling();
    signaling.listen(async (offer) => {
      const { answer, link } = await acceptOffer(offer);
      void link.then((open) => {
        const connection = new HostConnection({
          link: open, identity: hostIdentity, audit: (entry) => audit.push(entry),
          authorize: (clientKey) => { const role = members.get(clientKey); return role && builtinRoles[role]; },
          execute: async (command, params) => { executed.push({ command, params }); return { cmd: command, status: 'queued' }; },
        });
        connections.push(connection);
      }, () => undefined);
      return answer;
    });
    return signaling.accept(offerCode);
  },
  publish(topic: Topic, data: unknown) { return connections.map((connection) => connection.publish(topic, data)); },
  publishSpectrum() { return connections.map((connection) => connection.publishSpectrum({ kind: 'spectrum', seq: 1, bins: 'AAAA' })); },
  state: () => ({ ready: connections.map((connection) => connection.ready), executed, audit }),
};

let clientIdentity: Identity;
let connection: ClientConnection | undefined;
const live: { topic: string; data: unknown }[] = [];
const spectrum: unknown[] = [];

const client = {
  async init() {
    clientIdentity = await generateIdentity();
    return clientIdentity.publicKey;
  },
  /** Creates the offer code to give to the host and returns a function-free handle: call `finish` with the answer. */
  async createOffer() {
    const pending = await createClientOffer();
    (window as unknown as { pending?: typeof pending }).pending = pending;
    return encodeSignal(pending.offer);
  },
  async finish(answerCode: string, pinnedHostKey: string) {
    const pending = (window as unknown as { pending: Awaited<ReturnType<typeof createClientOffer>> }).pending;
    const link = await pending.complete(await decodeSignal(answerCode));
    connection = new ClientConnection({ link, identity: clientIdentity, pinnedHostKey, name: 'test client' });
    connection.onLive((frame) => live.push({ topic: frame.topic, data: frame.data }));
    connection.onSpectrum((frame) => spectrum.push(frame));
    const session = await connection.connect();
    return { role: session.role, safetyNumber: session.safetyNumber };
  },
  async request(command: string, params?: Record<string, unknown>) {
    try { return { ok: true as const, result: await connection!.request(command, params) }; }
    catch (error) { return { ok: false as const, code: error instanceof RemoteError ? error.code : String(error) }; }
  },
  async history() {
    try { await connection!.history('events'); return { ok: true as const }; }
    catch (error) { return { ok: false as const, code: error instanceof RemoteError ? error.code : String(error) }; }
  },
  frames: () => ({ live, spectrum }),
};

Object.assign(window, { remoteHost: host, remoteClient: client });
declare global {
  interface Window { remoteHost: typeof host; remoteClient: typeof client }
}
