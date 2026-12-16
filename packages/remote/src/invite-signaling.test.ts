// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from 'vitest';
import { generateIdentity } from './identity';
import { InviteSignaling } from './invite-signaling';

const sdp = (byte: string) => `v=0\r\na=fingerprint:sha-256 ${Array.from({ length: 32 }, () => byte).join(':')}\r\n`;

test('an invite offer is signed for one receiver, one request and one device', async () => {
  const [host, device, other] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
  const offer = { type: 'offer' as const, sdp: sdp('AB') };
  const answer = { type: 'answer' as const, sdp: sdp('CD') };
  const waiting: { request_id: string; grant_id: string; device_key: string; description: string }[] = [];
  const answers = new Map<string, string>();
  const listener = new InviteSignaling({ hostKey: host.publicKey, pollMs: 2, mailbox: {
    takeOffers: async () => waiting.splice(0),
    sendAnswer: async (id, sdp) => { answers.set(id, sdp); },
  } });
  const client = (key: string, altered = false) => new InviteSignaling({ hostKey: key, identity: device, name: 'Phone', pollMs: 2, timeoutMs: 250,
    mailbox: {
      sendOffer: async (id, description) => {
        // A signed description copied to a different request or device is ignored before the host sees the SDP.
        waiting.push({ request_id: id, grant_id: 'grant', device_key: altered ? other.publicKey : device.publicKey, description });
        if (altered) waiting.push({ request_id: 'a'.repeat(22), grant_id: 'grant', device_key: device.publicKey, description });
      },
      takeAnswer: async (id) => answers.get(id) ?? null,
    },
  });
  const handle = vi.fn(async () => answer);
  const stop = listener.listen(handle);
  try {
    await expect(client(host.publicKey).offer(offer)).resolves.toEqual(answer);
    await Promise.all([
      expect(client(other.publicKey).offer(offer)).rejects.toThrow('did not answer'),
      expect(client(host.publicKey, true).offer(offer)).rejects.toThrow('did not answer'),
    ]);
    expect(handle).toHaveBeenCalledExactlyOnceWith(offer, { clientKey: device.publicKey, name: 'Phone', userId: 'invite:grant' });
  } finally { stop(); }
});
