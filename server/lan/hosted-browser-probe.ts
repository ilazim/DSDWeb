// SPDX-License-Identifier: GPL-3.0-or-later
import { ClientConnection } from '../../packages/remote/src/client';
import { generateIdentity } from '../../packages/remote/src/identity';
import { decodeReceiverInvite } from '../../packages/remote/src/invite';
import { encodePairOffer, hostedPairingId } from '../../packages/remote/src/pairing';
import { createClientOffer } from '../../packages/remote/src/peer';
import { decodeSignal } from '../../packages/remote/src/signaling';

const identity = generateIdentity();
let offer: Awaited<ReturnType<typeof createClientOffer>> | undefined;
let client: ClientConnection | undefined;
let health: boolean[] = [];
let revoked = false;

Object.assign(window, { hostedTestGuest: {
  async offer(text: string, attempt: string) {
    const invite = await decodeReceiverInvite(text);
    if (!invite.mailbox || !invite.endpoint) throw new Error('Expected both signed routes.');
    offer = await createClientOffer({ rtcConfig: { iceServers: [] } });
    const binding = await hostedPairingId(invite.id, invite.mailbox, attempt, false);
    return encodePairOffer(await identity, { hostKey: invite.host, name: 'Synthetic guest', inviteId: binding, offer: offer.offer });
  },
  async connect(text: string, answer: string) {
    const invite = await decodeReceiverInvite(text);
    if (!offer) throw new Error('Missing hosted offer.');
    const link = await offer.complete(await decodeSignal(answer));
    health = [];
    revoked = false;
    client = new ClientConnection({ link, identity: await identity, pinnedHostKey: invite.host });
    client.onHealth((frame) => health.push(frame.up));
    client.onClose((_reason, error) => { revoked = error.code === 'denied'; });
    await client.connect();
  },
  health: () => health,
  revoked: () => revoked,
} });
