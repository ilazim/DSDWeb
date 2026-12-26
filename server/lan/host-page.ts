// SPDX-License-Identifier: GPL-3.0-or-later

import { HostService } from '../../packages/remote/src/host-service';
import { openHostDb } from '../../packages/remote/src/host-db';
import { openIdentity } from '../../packages/remote/src/identity';
import { createReceiverInvite } from '../../packages/remote/src/invite';
import { serveLanMailbox } from '../../packages/remote/src/lan-signaling';
import { defaultReceiverId } from '../../packages/remote/src/permissions';
import { decodeHostMessage, type InputKind, type Topic } from '../../packages/remote/src/protocol';
import { HostAudio } from '../../packages/remote/src/audio/host-audio';
import type { DmrAcceptance } from './receiver-acceptance';

const role = 'headless-view';
const audioRole = 'headless-clear-audio';
const profile = 'dsdweb-headless-lan';

async function start(endpoint: string, token: string, name: string, clearPcm: boolean, acceptance?: DmrAcceptance, mailbox = endpoint) {
  const [identity, db] = await Promise.all([openIdentity('host', profile + '-identity'), openHostDb(profile + '-host')]);
  const snapshot = new Map<Topic, unknown>();
  const audio = clearPcm ? new HostAudio() : undefined;
  const service = new HostService({ identity, db, snapshot: () => [...snapshot],
    audio,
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
  if (audio) await service.roles.put(audioRole, { name: 'Headless clear audio', permissions: ['live.view', 'audio.listen'] });
  service.setReceiver({ id: defaultReceiverId, name, input: 'none', up: false });
  service.setEnabled(true);
  let mailboxReady = false;
  // The LAN launcher proxies authenticated mailbox requests through the loopback host page.
  // The compatibility launcher can reach the bridge directly.
  const stopMailbox = serveLanMailbox(mailbox, token, (code) => service.answerLanInvite(code), (error) => {
    mailboxReady = !error;
  });
  let input: InputKind = 'none';
  let up = false;
  let recovery: 'retrying' | 'failed' | null = null;
  const sources = new Map<number, string>();
  let generation = 0;
  let listenGranted = false;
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
  return {
    ready: () => mailboxReady,
    async issue(listen: boolean) {
      if (!mailboxReady) throw new Error('LAN mailbox is not ready.');
      if (listen && !audio) throw new Error('Clear PCM is disabled.');
      const grant = listen ? audioRole : role;
      const { invite, text } = await createReceiverInvite(identity, { role: grant, label: name, endpoint });
      await service.invites.add({ id: invite.id, role: grant, label: invite.label, expires: invite.expires, maxUses: 1,
        boundAccess: true, routes: { lan: true } });
      listenGranted = listen;
      return { id: invite.id, key: text };
    },
    async revoke(id: string) {
      listenGranted = false;
      resetAudio();
      await service.revokeReceiverInvite(id);
    },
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
        if (!up || recovery || !listenGranted) return;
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
    close() { stopMailbox(); service.setEnabled(false); audio?.close(); db.close(); },
  };
}

export type LanHost = Awaited<ReturnType<typeof start>>;
declare global { interface Window { startHeadlessLan: typeof start; headlessLan: LanHost } }
window.startHeadlessLan = start;
