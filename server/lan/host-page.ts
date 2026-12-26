// SPDX-License-Identifier: GPL-3.0-or-later

import { HostService } from '../../packages/remote/src/host-service';
import { openHostDb, type InviteRecord } from '../../packages/remote/src/host-db';
import { openIdentity } from '../../packages/remote/src/identity';
import { createReceiverInvite } from '../../packages/remote/src/invite';
import { inviteTokenHash } from '../../packages/remote/src/device-claim';
import { serveHostedReceiverMailbox, type HostedReceiverMailbox, type HostedReceiverOffer } from '../../packages/remote/src/hosted-signaling';
import { serveLanMailbox } from '../../packages/remote/src/lan-signaling';
import { defaultReceiverId } from '../../packages/remote/src/permissions';
import { decodeHostMessage, type InputKind, type Topic } from '../../packages/remote/src/protocol';
import { HostAudio } from '../../packages/remote/src/audio/host-audio';
import type { DmrAcceptance } from './receiver-acceptance';
import type { HostedCall, HostedPageConfig, HostedReply } from './hosted-control';
import { bindHostedProfile, publishHostedGrant, recoverHostedPublishes } from './hosted-grants';

const role = 'headless-view';
const audioRole = 'headless-clear-audio';
const profile = 'dsdweb-headless-lan';

const identityStore = `${profile}-identity`;
const grantStore = `${profile}-host`;
const bindingKey = `${profile}-binding`;
const profileBinding = (endpoint: string, key: string) => JSON.stringify({ endpoint, key });

// Initialize both stores before publishing the receiver binding. On restart a
// missing store must not be mistaken for a receiver that has no grants yet.
async function prepare(endpoint: string) {
  if (localStorage.getItem(bindingKey) !== null
    || (await indexedDB.databases()).some(({ name }) => name === identityStore || name === grantStore)) {
    throw new Error('Unbound receiver storage requires operator recovery.');
  }
  const identity = await openIdentity('host', identityStore);
  (await openHostDb(grantStore)).close();
  localStorage.setItem(bindingKey, profileBinding(endpoint, identity.publicKey));
  return identity.publicKey;
}

async function checkProfile(endpoint: string, expectedKey?: string) {
  if (expectedKey !== undefined) {
    const names = (await indexedDB.databases()).map(({ name }) => name);
    if (localStorage.getItem(bindingKey) !== profileBinding(endpoint, expectedKey)
      || !names.includes(identityStore) || !names.includes(grantStore)) {
      throw new Error('The durable profile is missing matching receiver storage.');
    }
  }
  const identity = await openIdentity('host', identityStore);
  if (expectedKey !== undefined && identity.publicKey !== expectedKey) throw new Error('Durable receiver identity has changed.');
  return identity;
}

async function hostedCall<T>(call: HostedCall, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const reply = await window.headlessHostedCall(call).catch(() => ({ ok: false } as const));
  signal?.throwIfAborted();
  if (!reply.ok) throw new Error('Hosted mailbox is unavailable.');
  return reply.value as T;
}

const hostedMailbox: HostedReceiverMailbox = {
  takeOffers: (signal, limit) => hostedCall<readonly HostedReceiverOffer[]>(['takeOffers', limit], signal),
  revoke: (digest, signal) => hostedCall(['revoke', digest], signal),
  active: (id, digest, signal) => hostedCall(['active', id, digest], signal),
  answered: (id, digest, signal) => hostedCall(['answered', id, digest], signal),
  finish: (id, digest, answer, scope, expires, signal) => hostedCall(['finish', id, digest, answer, scope, expires ?? null], signal),
};

async function start(endpoint: string, token: string, name: string, clearPcm: boolean, acceptance?: DmrAcceptance, mailbox = endpoint,
  expectedKey?: string, hosted?: HostedPageConfig) {
  const identity = await checkProfile(endpoint, expectedKey);
  const db = await openHostDb(grantStore);
  const snapshot = new Map<Topic, unknown>();
  const audio = clearPcm ? new HostAudio() : undefined;
  const service = new HostService({ identity, db, snapshot: () => [...snapshot],
    audio,
    hostedStunUrls: hosted?.stunUrls,
    peer: { rtcConfig: { iceServers: [] }, createPeer: (config) => {
      const peer = new RTCPeerConnection(config);
      peer.addEventListener('datachannel', ({ channel }) => {
        const expected = (channel.label === 'live' && channel.ordered && channel.maxRetransmits === null)
          || (channel.label === 'spectrum' && !channel.ordered && channel.maxRetransmits === 0);
        if (!expected || channel.maxPacketLifeTime !== null) peer.close();
      });
      return peer;
    } },
    command: async () => { throw new Error('This host is read-only.'); },
    healthMs: 1000,
  });
  await service.roles.put(role, { name: 'Headless live view', permissions: ['live.view'] });
  await service.roles.put(audioRole, { name: 'Headless clear audio', permissions: clearPcm ? ['live.view', 'audio.listen'] : ['live.view'] });
  // Admission, one-use counts and revocation all live in the existing IndexedDB
  // stores. An invite's private export file is only delivery scratch.
  // Include expired records so an explicit revoke can still remove the grant.
  const stored = await db.getAll('invites');
  if (stored.length > 1 || stored.some((invite) => (invite.role !== role && invite.role !== audioRole)
    || !invite.boundAccess || !invite.routes?.lan || invite.maxUses !== 1
    || (invite.routes.mailbox ? invite.routes.mailbox !== hosted?.receiverId || !/^[a-f0-9]{64}$/.test(invite.routes.digest ?? '') : !!invite.routes.digest))) {
    throw new Error('Invalid standalone receiver grants.');
  }
  if (hosted) {
    // Pin before any remote operation. A changed project must not inherit old invite digests.
    await bindHostedProfile(db, hosted.binding);
    await recoverHostedPublishes(db, hosted.receiverId);
  }
  let grant: InviteRecord | undefined = stored[0];
  service.setReceiver({ id: defaultReceiverId, name, input: 'none', up: false });
  service.setEnabled(true);
  let mailboxReady = false;
  // The LAN launcher proxies authenticated mailbox requests through the loopback host page.
  // The compatibility launcher can reach the bridge directly.
  const stopMailbox = serveLanMailbox(mailbox, token, (code) => service.answerLanInvite(code), (error) => {
    mailboxReady = !error;
  });
  let hostedReady = false;
  const stopHosted = hosted && serveHostedReceiverMailbox(service, hosted.receiverId, hostedMailbox, {
    issuing: true, onStatus: (ready) => { hostedReady = ready; },
  });
  let input: InputKind = 'none';
  let up = false;
  let recovery: 'retrying' | 'failed' | null = null;
  const sources = new Map<number, string>();
  let generation = 0;
  const resetAudio = () => {
    sources.clear();
    audio?.resetInput(defaultReceiverId);
    generation++;
  };
  const resetSlot = (slot: number) => {
    const source = sources.get(slot);
    if (source) audio?.revokeTaggedSource(source, defaultReceiverId);
    sources.delete(slot);
  };
  const revoke = async () => {
    if (!grant) return;
    const id = grant.id;
    grant = undefined;
    resetAudio();
    await service.revokeReceiverInvite(id);
  };
  return {
    ready: () => mailboxReady,
    routes: () => ({ lan: mailboxReady, hosted: hostedReady }),
    async issue(listen: boolean, dual = false) {
      if (!mailboxReady || (dual && (!hosted || !hostedReady))) return null;
      if ((listen && !audio) || (grant && (grant.expires === null || grant.expires > Date.now()))) return null;
      // Remove the old binding as well as the expired invite, so that a former
      // member can redeem a new explicitly issued grant.
      await revoke();
      const receiver = dual ? hosted?.receiverId : undefined;
      const { invite, text } = await createReceiverInvite(identity, { role: listen ? audioRole : role, label: name, endpoint, mailbox: receiver });
      const record: InviteRecord = { id: invite.id, role: invite.role, label: invite.label, expires: invite.expires, maxUses: 1,
        boundAccess: true, routes: { lan: true, ...(receiver && { mailbox: receiver, digest: await inviteTokenHash(invite.id) }) } };
      if (receiver) {
        if (!await publishHostedGrant(db, record, (digest, expires) => hostedCall(['publish', digest, expires]), () => mailboxReady && hostedReady)) return null;
      } else await service.invites.add(record);
      grant = record;
      return text;
    },
    revoke,
    async counts() {
      return { connected: service.clientDetails().length, members: (await service.members.list()).length,
        invites: (await service.invites.list()).length };
    },
    ingest(line: string) {
      const local = JSON.parse(line);
      if (audio && local.type === 'clear-pcm-reset') {
        if (local.slot === 0 || local.slot === 1) resetSlot(local.slot);
        else resetAudio();
        return;
      }
      if (audio && local.type === 'clear-pcm') {
        // Rust already checked this private child pipe. Decode the exact little-endian 8 kHz block.
        if (!up || recovery || grant?.role !== audioRole || (grant.expires !== null && grant.expires <= Date.now())) return;
        const dmr = local.protocol === 'dmr';
        if (local.verdict !== 'clear' || (local.slot !== 0 && !(dmr && local.slot === 1))
          || typeof local.pcm !== 'string' || !/^[0-9a-f]{640}$/.test(local.pcm)) {
          throw new Error('Invalid clear PCM block.');
        }
        const lane = dmr ? 'dmr' : 'p25-phase1';
        const callId = `${lane}:${local.slot}:${local.epoch}`;
        if (sources.get(local.slot) !== callId) {
          if (dmr) resetSlot(local.slot);
          else resetAudio();
          sources.set(local.slot, callId);
        }
        const tag = { callId, generation, lane, slot: dmr ? local.slot : null };
        const pcm = new DataView(new ArrayBuffer(320));
        for (let i = 0; i < pcm.byteLength; i++) pcm.setUint8(i, Number.parseInt(local.pcm.slice(i * 2, i * 2 + 2), 16));
        const samples = Int16Array.from({ length: 160 }, (_, i) => pcm.getInt16(i * 2, true));
        audio.setTaggedSource({ ...tag, tg: local.tg, src: acceptance ? null : local.src, enc: false, kind: 'group', streamAllowed: true,
          ...(dmr && { protocolLabel: 'DMR' }) });
        audio.pushTaggedPcm({ ...tag, samples, samplePos: local.samplePos });
        return;
      }
      const decoded = decodeHostMessage(line);
      if (!decoded.ok) throw new Error('Invalid local receiver frame.');
      const frame = decoded.message;
      if (frame.type === 'health') {
        if (input !== frame.input || up !== frame.up || recovery !== (frame.recovery ?? null)) {
          input = frame.input;
          up = frame.up;
          recovery = frame.recovery ?? null;
          if (!up || recovery) resetAudio();
          service.receiverState(defaultReceiverId, { input, up, recovery, resetDecode: !up });
        }
      } else if (frame.type === 'live' && ['status', 'system', 'call'].includes(frame.topic)) {
        if (acceptance && frame.topic === 'call') return;
        snapshot.set(frame.topic, frame.data);
        service.publish(frame.topic, frame.data);
      } else {
        throw new Error('Unsupported local receiver frame.');
      }
    },
    receiverEnded() {
      resetAudio();
      for (const topic of snapshot.keys()) {
        const empty = topic === 'call' ? { slots: [] } : {};
        service.publish(topic, empty);
      }
      snapshot.clear();
      up = false;
      service.receiverState(defaultReceiverId, { up, recovery, resetDecode: true });
    },
    close() { stopHosted?.(); stopMailbox(); service.setEnabled(false); audio?.close(); db.close(); },
  };
}

export type LanHost = Awaited<ReturnType<typeof start>>;
declare global { interface Window {
  prepareHeadlessLan: typeof prepare;
  checkHeadlessProfile(endpoint: string, key: string): Promise<void>;
  startHeadlessLan: typeof start;
  headlessLan: LanHost;
  headlessHostedCall(call: HostedCall): Promise<HostedReply>;
} }
window.prepareHeadlessLan = prepare;
window.checkHeadlessProfile = async (endpoint, key) => { await checkProfile(endpoint, key); };
window.startHeadlessLan = start;
