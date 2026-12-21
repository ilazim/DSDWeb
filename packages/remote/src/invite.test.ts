// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { fromBase64Url, toBase64Url } from './encoding';
import { generateIdentity } from './identity';
import { createInvite, createReceiverInvite, decodeInvite, decodeReceiverInvite, receiverInvitePrefix } from './invite';
import { decodePairOffer, encodePairOffer } from './pairing';

const prefix = 'dsdweb-invite1.';
const edit = (text: string, change: (value: Record<string, unknown>) => void, kind = prefix) => {
  const value = JSON.parse(new TextDecoder().decode(fromBase64Url(text.slice(kind.length)))) as Record<string, unknown>;
  change(value);
  return kind + toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
};

describe('invite', () => {
  test('round-trips the host key, role and name', async () => {
    const host = await generateIdentity();
    const { text, invite } = await createInvite(host, { role: 'monitor', label: 'Roof receiver' });
    expect(await decodeInvite(text)).toEqual(invite);
    expect(invite).toMatchObject({ host: host.publicKey, role: 'monitor', label: 'Roof receiver' });
  });

  test('rejects an edited role, host key, name, expiry or id', async () => {
    const [host, other] = await Promise.all([generateIdentity(), generateIdentity()]);
    const { text } = await createInvite(host, { role: 'listener', label: 'A' });
    await expect(decodeInvite(edit(text, (v) => { v.r = 'owner'; }))).rejects.toThrow(/altered/);
    await expect(decodeInvite(edit(text, (v) => { v.l = 'B'; }))).rejects.toThrow(/altered/);
    await expect(decodeInvite(edit(text, (v) => { v.e = Number(v.e) + 1000; }))).rejects.toThrow(/altered/);
    await expect(decodeInvite(edit(text, (v) => { v.i = 'A'.repeat(22); }))).rejects.toThrow(/altered/);
    // Swapping in another host key leaves a signature by the first key, which does not verify.
    await expect(decodeInvite(edit(text, (v) => { v.h = other.publicKey; }))).rejects.toThrow(/altered/);
  });

  test('binds the HTTPS LAN bridge to the invite signature', async () => {
    const host = await generateIdentity();
    const endpoint = 'https://receiver.example:8766';
    const { text } = await createInvite(host, { role: 'listener', label: 'LAN receiver', endpoint });
    expect(await decodeInvite(text)).toMatchObject({ endpoint });
    await expect(decodeInvite(edit(text, (v) => { v.a = 'https://other.example'; }))).rejects.toThrow(/altered/);
    await expect(decodeInvite(edit(text, (v) => { delete v.a; }))).rejects.toThrow(/altered/);
    await expect(createInvite(host, { role: 'listener', label: 'LAN receiver', endpoint: 'http://receiver.example' })).rejects.toThrow(/HTTPS/);
  });

  test('rejects unknown fields, wrong prefix, garbage and expired invites', async () => {
    const host = await generateIdentity();
    const { text } = await createInvite(host, { role: 'listener', label: 'A', now: 1000, ttlMs: 500 });
    await expect(decodeInvite(text, 2000)).rejects.toThrow(/expired/);
    await expect(decodeInvite(text, 1200)).resolves.toMatchObject({ role: 'listener' });
    await expect(decodeInvite(edit(text, (v) => { v.extra = 1; }), 1200)).rejects.toThrow(/valid/);
    await expect(decodeInvite(text.replace(prefix, 'other.'))).rejects.toThrow(/not a DSDWeb invite/);
    await expect(decodeInvite(`${prefix}!!!`)).rejects.toThrow(/valid/);
    await expect(decodeInvite(prefix + 'A'.repeat(5000))).rejects.toThrow();
  });

  test('tolerates whitespace from copy and paste', async () => {
    const host = await generateIdentity();
    const { text, invite } = await createInvite(host, { role: 'feed', label: 'A' });
    expect(await decodeInvite(`  ${text.slice(0, 40)}\n${text.slice(40)}  `)).toEqual(invite);
  });

  test('explicit No expiry is signed and does not expire in the decoder', async () => {
    const host = await generateIdentity();
    const { text, invite } = await createInvite(host, { role: 'listener', label: 'Roof receiver', ttlMs: null });
    expect(await decodeInvite(text, Number.MAX_SAFE_INTEGER)).toEqual({ ...invite, expires: null });
    await expect(decodeInvite(edit(text, (value) => { value.e = 1000; }), 500)).rejects.toThrow(/altered/);
  });
});

describe('receiver invite', () => {
  const endpoint = 'https://receiver.example:8766';
  const mailbox = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';

  test('round-trips either or both routes with a single invite ID', async () => {
    const host = await generateIdentity();
    for (const routes of [{ endpoint }, { mailbox }, { endpoint, mailbox }]) {
      const { invite, text } = await createReceiverInvite(host, { role: 'listener', label: 'Bench receiver', ttlMs: null, ...routes });
      expect(await decodeReceiverInvite(text)).toEqual(invite);
      expect(invite).toMatchObject({ host: host.publicKey, id: expect.any(String), expires: null, ...routes });
      await expect(decodeInvite(text)).rejects.toThrow(/not a DSDWeb invite/);
    }
    await expect(createReceiverInvite(host, { role: 'listener', label: 'No routes' })).rejects.toThrow(/route/);
    await expect(createReceiverInvite(host, { role: 'listener', label: 'Bad bridge', endpoint: 'http://receiver.example' })).rejects.toThrow(/HTTPS/);
    await expect(createReceiverInvite(host, { role: 'listener', label: 'Bad mailbox', mailbox: 'https://other.example/' })).rejects.toThrow();
  });

  test('rejects a changed route, a version swap and an expired invite', async () => {
    const host = await generateIdentity();
    const { text } = await createReceiverInvite(host, { role: 'listener', label: 'Bench receiver', endpoint, mailbox, now: 1000, ttlMs: 1000 });
    await expect(decodeReceiverInvite(edit(text, (v) => { v.a = 'https://other.example'; }, receiverInvitePrefix), 1500)).rejects.toThrow(/altered/);
    await expect(decodeReceiverInvite(edit(text, (v) => { delete v.m; }, receiverInvitePrefix), 1500)).rejects.toThrow(/altered/);
    const legacy = edit(text, (v) => { v.v = 1; delete v.m; }, receiverInvitePrefix).replace(receiverInvitePrefix, prefix);
    await expect(decodeInvite(legacy, 1500)).rejects.toThrow(/altered/);
    await expect(decodeReceiverInvite(text, 2000)).rejects.toThrow(/expired/);
  });
});

const sdp = (fingerprint = 'AB'.repeat(32).match(/../g)!.join(':')) => `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\n`;

describe('pairing code', () => {
  test('round-trips and is bound to the receiver', async () => {
    const [device, host] = await Promise.all([generateIdentity(), generateIdentity()]);
    const code = await encodePairOffer(device, { hostKey: host.publicKey, name: 'Phone', inviteId: 'I'.repeat(22), offer: { type: 'offer', sdp: sdp() } });
    expect(await decodePairOffer(code, host.publicKey)).toMatchObject({ clientKey: device.publicKey, name: 'Phone', inviteId: 'I'.repeat(22) });
    const another = await generateIdentity();
    await expect(decodePairOffer(code, another.publicKey)).rejects.toThrow(/another receiver/);
  });

  test('rejects a code whose name, invite or SDP was changed', async () => {
    const [device, host] = await Promise.all([generateIdentity(), generateIdentity()]);
    const code = await encodePairOffer(device, { hostKey: host.publicKey, name: 'Phone', inviteId: 'I'.repeat(22), offer: { type: 'offer', sdp: sdp() } });
    const { inflateBytes, deflateBytes } = await import('./signaling');
    const body = JSON.parse(new TextDecoder().decode(await inflateBytes(fromBase64Url(code.slice('dsdweb-pair1.'.length)), 1 << 20))) as Record<string, unknown>;
    const remake = async (change: (value: Record<string, unknown>) => void) => {
      const copy = { ...body };
      change(copy);
      return `dsdweb-pair1.${toBase64Url(await deflateBytes(new TextEncoder().encode(JSON.stringify(copy)), 1 << 20))}`;
    };
    await expect(decodePairOffer(await remake((v) => { v.n = 'Admin'; }), host.publicKey)).rejects.toThrow(/altered/);
    await expect(decodePairOffer(await remake((v) => { v.i = 'J'.repeat(22); }), host.publicKey)).rejects.toThrow(/altered/);
    await expect(decodePairOffer(await remake((v) => { v.sdp = sdp('CD'.repeat(32).match(/../g)!.join(':')); }), host.publicKey)).rejects.toThrow(/altered/);
    // Presenting someone else's signature under another device key fails too.
    const thief = await generateIdentity();
    await expect(decodePairOffer(await remake((v) => { v.k = thief.publicKey; }), host.publicKey)).rejects.toThrow(/altered/);
    await expect(decodePairOffer(await remake((v) => { v.extra = 1; }), host.publicKey)).rejects.toThrow(/valid/);
  });
});
