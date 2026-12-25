// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest';
import { lengthPrefixed, toBase64Url } from './encoding';
import { generateIdentity } from './identity';
import { encodePairOffer } from './pairing';
import {
  RealtimeSignaling, signalingTopic, type RealtimeChannelLike, type RealtimeClientLike,
} from './realtime-signaling';
import type { SignalDescription } from './signaling';

const fingerprint = (seed: number) => Array.from({ length: 32 }, (_, index) => ((index * 7 + seed) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdp = (seed: number) => ['v=0', 's=-', 't=0 0', `a=fingerprint:sha-256 ${fingerprint(seed)}`, 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ''].join('\r\n');
const server = '11111111-1111-4111-8111-111111111111';
const userA = '22222222-2222-4222-8222-222222222222';
const userB = '33333333-3333-4333-8333-333333333333';

/** A stand-in for Realtime: channels with the same topic hear each other's broadcasts (not their own). */
class Hub {
  readonly joined: FakeChannel[] = [];
  readonly sent: { topic: string; event: string; payload: any }[] = [];
  readonly options: { private: boolean }[] = [];
  deny = false;
  client(): RealtimeClientLike {
    return { channel: (topic, options) => { this.options.push({ private: options.config.private }); const channel = new FakeChannel(this, topic); this.joined.push(channel); return channel; } };
  }
  peers(channel: FakeChannel) { return this.joined.filter((other) => other !== channel && other.topic === channel.topic && other.live); }
}

class FakeChannel implements RealtimeChannelLike {
  live = false;
  readonly #handlers: { type: string; event?: string; callback: (message: any) => void }[] = [];
  constructor(private readonly hub: Hub, readonly topic: string) {}
  on(type: string, filter: Record<string, unknown>, callback: (message: any) => void) { this.#handlers.push({ type, event: filter.event as string, callback }); return this; }
  subscribe(callback?: (status: string, error?: Error) => void) {
    queueMicrotask(() => { if (this.hub.deny) callback?.('CHANNEL_ERROR', new Error('denied')); else { this.live = true; callback?.('SUBSCRIBED'); } });
    return this;
  }
  deliver(type: string, event: string, message: unknown) { for (const handler of this.#handlers) if (handler.type === type && handler.event === event) handler.callback(message); }
  async send(message: { type: 'broadcast'; event: string; payload: unknown }) {
    this.hub.sent.push({ topic: this.topic, event: message.event, payload: message.payload });
    for (const peer of this.hub.peers(this)) peer.deliver('broadcast', message.event, { event: message.event, payload: message.payload });
  }
  async unsubscribe() { this.live = false; }
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup() {
  const [host, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const hub = new Hub();
  const hostSide = new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: host.publicKey, identity: host });
  const clientSide = (timeoutMs = 500, key = host.publicKey, identity = device, userId = userA) =>
    new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: key, identity, userId, name: 'Phone', timeoutMs, resendMs: 30 });
  return { host, device, hub, hostSide, clientSide };
}

describe('Realtime signaling', () => {
  test('carries an offer to the host and the answer back, on a private channel of that member', async () => {
    const { device, hub, hostSide, clientSide } = await setup();
    const seen: { offer: SignalDescription; from?: { clientKey: string; name: string; userId?: string } }[] = [];
    const stop = hostSide.listen(async (offer, from) => { seen.push({ offer, from }); return { type: 'answer', sdp: sdp(2) }; });
    hostSide.setMembers([userA]);
    await wait();
    const answer = await clientSide().offer({ type: 'offer', sdp: sdp(1) });
    expect(answer).toEqual({ type: 'answer', sdp: sdp(2) });
    expect(seen).toHaveLength(1);
    expect(seen[0].offer).toEqual({ type: 'offer', sdp: sdp(1) });
    // The adapter reports the account of the channel the offer came on; the device key comes from its signature.
    expect(seen[0].from).toEqual({ clientKey: device.publicKey, name: 'Phone', userId: userA });
    expect(hub.options.every((entry) => entry.private)).toBe(true);
    expect(hub.joined.every((channel) => channel.topic === signalingTopic(server, userA))).toBe(true);
    expect(hub.sent.map((message) => message.event).sort()).toEqual(['answer', 'offer']);
    stop();
  });

  test('members cannot see each other: every member has a channel of their own, and only the host serves several', async () => {
    const { hub, hostSide, clientSide, host } = await setup();
    const other = await generateIdentity();
    const handled: string[] = [];
    hostSide.listen(async (_offer, from) => { handled.push(`${from?.userId}`); return { type: 'answer', sdp: sdp(2) }; });
    hostSide.setMembers([userA, userB]);
    await wait();
    const pending = clientSide(300, host.publicKey, other, userB).offer({ type: 'offer', sdp: sdp(1) });
    await pending;
    // A's channel never carried B's offer, so a member who listens on their own channel hears nothing of it.
    const spy = hub.client().channel(signalingTopic(server, userA), { config: { private: true, broadcast: { self: false } } }) as FakeChannel;
    const heard: unknown[] = [];
    spy.on('broadcast', { event: 'offer' }, (message) => heard.push(message));
    spy.subscribe();
    await wait();
    await clientSide(300, host.publicKey, other, userB).offer({ type: 'offer', sdp: sdp(1) });
    expect(heard).toEqual([]);
    expect(hub.sent.filter((message) => message.event === 'offer').every((message) => message.topic === signalingTopic(server, userB))).toBe(true);
    expect(handled.every((user) => user === userB)).toBe(true);
  });

  test('the host listens only on the channels of the accounts it was given and drops those that leave', async () => {
    const { hub, hostSide } = await setup();
    hostSide.listen(async () => ({ type: 'answer', sdp: sdp(2) }));
    hostSide.setMembers([userA, 'not-a-uuid', userB]);
    await wait();
    expect(hub.joined.filter((channel) => channel.live).map((channel) => channel.topic).sort()).toEqual([signalingTopic(server, userA), signalingTopic(server, userB)]);
    hostSide.setMembers([userB]);
    await wait();
    expect(hub.joined.filter((channel) => channel.live).map((channel) => channel.topic)).toEqual([signalingTopic(server, userB)]);
  });

  test('the client leaves the channel when it is done, and when it fails', async () => {
    const { hub, hostSide, clientSide } = await setup();
    const stop = hostSide.listen(async () => ({ type: 'answer', sdp: sdp(2) }));
    hostSide.setMembers([userA]);
    await wait();
    await clientSide().offer({ type: 'offer', sdp: sdp(1) });
    expect(hub.joined.filter((channel) => channel.live)).toHaveLength(1);
    stop();
    await wait();
    expect(hub.joined.filter((channel) => channel.live)).toHaveLength(0);
  });

  test('a client that is early is answered once the host picks its channel up', async () => {
    const { hostSide, clientSide } = await setup();
    hostSide.listen(async () => ({ type: 'answer', sdp: sdp(2) }));
    const pending = clientSide(1000).offer({ type: 'offer', sdp: sdp(1) });
    await wait(80);
    hostSide.setMembers([userA]);
    await expect(pending).resolves.toEqual({ type: 'answer', sdp: sdp(2) });
  });

  test('times out when the host is offline, and fails clearly when the channel refuses the join', async () => {
    const { hub, clientSide } = await setup();
    await expect(clientSide(50).offer({ type: 'offer', sdp: sdp(1) })).rejects.toThrow(/did not answer/);
    hub.deny = true;
    await expect(clientSide().offer({ type: 'offer', sdp: sdp(1) })).rejects.toThrow(/Could not join/);
  });

  test('cancelling a pending account offer leaves the private channel', async () => {
    const { hub, clientSide } = await setup();
    const stop = new AbortController();
    const answer = clientSide(500).offer({ type: 'offer', sdp: sdp(1) }, stop.signal);
    await vi.waitFor(() => expect(hub.joined.some((channel) => channel.live)).toBe(true), { interval: 5 });
    stop.abort();
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
    expect(hub.joined.some((channel) => channel.live)).toBe(false);
  });

  test('the host ignores offers that are unsigned, malformed, for another host, altered or repeated', async () => {
    const { host, device, hub, hostSide } = await setup();
    const handled: unknown[] = [];
    hostSide.listen(async (offer) => { handled.push(offer); return { type: 'answer', sdp: sdp(2) }; });
    hostSide.setMembers([userA]);
    await wait();
    const other = hub.client().channel(signalingTopic(server, userA), { config: { private: true, broadcast: { self: false } } }) as FakeChannel;
    other.subscribe();
    await wait();
    const id = 'abcdefghijklmnopqrstuv';
    const expires = Date.now() + 60_000;
    const send = (payload: unknown) => other.send({ type: 'broadcast', event: 'offer', payload });
    await send({ id, expires, pair: 'dsdweb-pair1.garbage' });
    await send({ id: 'short', expires, pair: 'x' });
    await send('not an object');
    await send({ id, expires, pair: 'x', extra: true });
    const forHostB = await encodePairOffer(device, { hostKey: (await generateIdentity()).publicKey, name: 'Phone', offer: { type: 'offer', sdp: sdp(1) } });
    await send({ id, expires, pair: forHostB });
    const validId = 'cccccccccccccccccccccc';
    const binding = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', lengthPrefixed('dsdweb-remote/v1/account-offer', [other.topic, validId, String(expires)]))));
    const good = await encodePairOffer(device, { hostKey: host.publicKey, name: 'Phone', inviteId: binding, offer: { type: 'offer', sdp: sdp(1) } });
    const altered = good.slice(0, -4) + (good.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await send({ id: 'bbbbbbbbbbbbbbbbbbbbbb', expires, pair: altered });
    await send({ id, expires, pair: good });
    await send({ id: validId, expires: expires + 100, pair: good });
    hostSide.setMembers([userA, userB]);
    const secondTopic = hub.client().channel(signalingTopic(server, userB), { config: { private: true, broadcast: { self: false } } });
    secondTopic.subscribe();
    await wait();
    await secondTopic.send({ type: 'broadcast', event: 'offer', payload: { id: validId, expires, pair: good } });
    await wait();
    expect(handled).toEqual([]);
    await vi.waitFor(async () => {
      await send({ id: validId, expires, pair: good });
      expect(handled).toHaveLength(1);
    }, { interval: 25 });
    await send({ id: validId, expires, pair: good });
    await wait();
    expect(handled).toHaveLength(1);
  });

  test('the client ignores unsigned answers and requires the pinned host signature for this request', async () => {
    const { host, device, hub, clientSide } = await setup();
    const pending = clientSide(1000, host.publicKey, device, userA).offer({ type: 'offer', sdp: sdp(1) });
    await wait();
    const impostor = hub.client().channel(signalingTopic(server, userA), { config: { private: true, broadcast: { self: false } } }) as FakeChannel;
    impostor.subscribe();
    await wait();
    const request = await vi.waitFor(() => {
      const message = hub.sent.find((item) => item.event === 'offer');
      expect(message).toBeDefined();
      return message!.payload as { id: string };
    }, { interval: 5 });
    const answer = { id: request.id, to: device.publicKey, sdp: sdp(2) };
    const statement = lengthPrefixed('dsdweb-remote/v1/account-answer', [impostor.topic, answer.id, answer.to, answer.sdp]);
    const proof = await host.sign(statement);
    const send = (payload: unknown) => impostor.send({ type: 'broadcast', event: 'answer', payload });
    await send({ ...answer, sdp: sdp(3) });
    await send({ ...answer, sdp: sdp(3), proof });
    await send({ ...answer, proof: await host.sign(lengthPrefixed('dsdweb-remote/v1/account-answer', [signalingTopic(server, userB), answer.id, answer.to, answer.sdp])) });
    await send({ ...answer, proof: await device.sign(statement) });
    await send({ ...answer, id: 'zzzzzzzzzzzzzzzzzzzzzz', proof });
    await send({ ...answer, to: host.publicKey, proof });
    await send({ ...answer, proof });
    await expect(pending).resolves.toEqual({ type: 'answer', sdp: answer.sdp });
  });

  test('a client without an identity or account cannot offer, and malformed ids never reach a topic', async () => {
    const { hub, host } = await setup();
    await expect(new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: host.publicKey }).offer({ type: 'offer', sdp: sdp(1) }))
      .rejects.toThrow(/no client side/);
    const identity = await generateIdentity();
    await expect(new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: host.publicKey, identity, userId: 'a:b' }).offer({ type: 'offer', sdp: sdp(1) }))
      .rejects.toThrow(/Invalid server or account/);
    expect(hub.joined).toHaveLength(0);
  });
});
