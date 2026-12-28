// SPDX-License-Identifier: GPL-3.0-or-later

import { ClientConnection, RemoteError } from '../../packages/remote/src/client';
import { openIdentity } from '../../packages/remote/src/identity';
import { decodeReceiverInvite } from '../../packages/remote/src/invite';
import { lanClientSignaling } from '../../packages/remote/src/lan-signaling';
import { createClientOffer } from '../../packages/remote/src/peer';

// Independent protocol probe for a permission the unchanged application doesn't put on screen.
// It still uses the shipping signing, signaling, and WebRTC implementation.
async function denied(key: string) {
  const invite = await decodeReceiverInvite(key);
  if (!invite.endpoint) throw new Error('Missing LAN endpoint.');
  const identity = await openIdentity('headless-wire-probe');
  const attempt = await createClientOffer({ rtcConfig: { iceServers: [] } });
  try {
    const response = await lanClientSignaling(invite.endpoint, identity, invite.host, 'Permission probe', invite.id).offer(attempt.offer);
    const link = await attempt.complete(response);
    const client = new ClientConnection({ link, identity, pinnedHostKey: invite.host });
    try {
      const session = await client.connect();
      const peer = link.peer;
      if (!peer || peer.getReceivers().length !== 0) return false;
      if (session.role.permissions.join(',') !== 'live.view') return false;
      try { await client.request('rtl_set_freq', { value: 851375000 }); }
      catch (err) { return err instanceof RemoteError && err.code === 'denied'; }
      return false;
    } finally { client.close(); }
  } finally { attempt.cancel(); }
}
declare global { interface Window { headlessDeniedProbe: typeof denied } }
window.headlessDeniedProbe = denied;
