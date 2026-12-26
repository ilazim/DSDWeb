// SPDX-License-Identifier: GPL-3.0-or-later

import { HostService } from '../../packages/remote/src/host-service';
import { openHostDb } from '../../packages/remote/src/host-db';
import { openIdentity } from '../../packages/remote/src/identity';
import { createReceiverInvite } from '../../packages/remote/src/invite';
import { serveLanMailbox } from '../../packages/remote/src/lan-signaling';
import { defaultReceiverId } from '../../packages/remote/src/permissions';
import { decodeHostMessage, type InputKind, type Topic } from '../../packages/remote/src/protocol';

const role = 'headless-view';
const profile = 'dsdweb-headless-lan';

async function start(endpoint: string, token: string, name: string) {
  const [identity, db] = await Promise.all([openIdentity('host', profile + '-identity'), openHostDb(profile + '-host')]);
  const snapshot = new Map<Topic, unknown>();
  const service = new HostService({ identity, db, snapshot: () => [...snapshot],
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
  service.setReceiver({ id: defaultReceiverId, name, input: 'none', up: false });
  service.setEnabled(true);
  let mailboxReady = false;
  // The host page stays on a separate loopback origin from the bridge-served client. The
  // shared adapter otherwise supplies Origin automatically on a cross-origin POST.
  const stopMailbox = serveLanMailbox(endpoint, token, (code) => service.answerLanInvite(code), (error) => {
    mailboxReady = !error;
  });
  let input: InputKind = 'none';
  let up = false;
  let recovery: 'retrying' | 'failed' | null = null;
  return {
    ready: () => mailboxReady,
    async issue() {
      if (!mailboxReady) throw new Error('LAN mailbox is not ready.');
      const { invite, text } = await createReceiverInvite(identity, { role, label: name, endpoint });
      await service.invites.add({ id: invite.id, role, label: invite.label, expires: invite.expires, maxUses: 1,
        boundAccess: true, routes: { lan: true } });
      return { id: invite.id, key: text };
    },
    revoke: (id: string) => service.revokeReceiverInvite(id),
    async counts() {
      return { connected: service.clientDetails().length, members: (await service.members.list()).length,
        invites: (await service.invites.list()).length };
    },
    ingest(line: string) {
      const decoded = decodeHostMessage(line);
      if (!decoded.ok) throw new Error('Invalid local receiver frame.');
      const frame = decoded.message;
      if (frame.type === 'health') {
        if (input !== frame.input || up !== frame.up || recovery !== (frame.recovery ?? null)) {
          input = frame.input;
          up = frame.up;
          recovery = frame.recovery ?? null;
          service.receiverState(defaultReceiverId, { input, up, recovery, resetDecode: !up });
        }
      } else if (frame.type === 'live' && ['status', 'system', 'call'].includes(frame.topic)) {
        snapshot.set(frame.topic, frame.data);
        service.publish(frame.topic, frame.data);
      } else {
        throw new Error('Unsupported local receiver frame.');
      }
    },
    receiverEnded() {
      for (const topic of snapshot.keys()) {
        const empty = topic === 'call' ? { slots: [] } : {};
        service.publish(topic, empty);
      }
      snapshot.clear();
      up = false;
      service.receiverState(defaultReceiverId, { up, resetDecode: true });
    },
    close() { stopMailbox(); service.setEnabled(false); db.close(); },
  };
}

export type LanHost = Awaited<ReturnType<typeof start>>;
declare global { interface Window { startHeadlessLan: typeof start; headlessLan: LanHost } }
window.startHeadlessLan = start;
