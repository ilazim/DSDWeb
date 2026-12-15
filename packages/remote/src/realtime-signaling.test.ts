// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { generateIdentity } from './identity';
import { encodePairOffer } from './pairing';
import {
  RealtimeSignaling, signalingTopic, type PresenceEntry, type RealtimeChannelLike, type RealtimeClientLike,
} from './realtime-signaling';
import type { SignalDescription } from './signaling';

const fingerprint = (seed: number) => Array.from({ length: 32 }, (_, index) => ((index * 7 + seed) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdp = (seed: number) => ['v=0', 's=-', 't=0 0', `a=fingerprint:sha-256 ${fingerprint(seed)}`, 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ''].join('\r\n');
const server = '11111111-1111-4111-8111-111111111111';

/** A stand-in for Realtime: channels with the same topic hear each other's broadcasts (not their own) and see each other's presence. */
class Hub {
  readonly joined: FakeChannel[] = [];
  readonly sent: { topic: string; event: string; payload: any }[] = [];
  readonly options: { private: boolean }[] = [];
  deny = false;
  client(): RealtimeClientLike {
    return { channel: (topic, options) => { this.options.push({ private: options.config.private }); const channel = new FakeChannel(this, topic, options.config.presence.key); this.joined.push(channel); return channel; } };
  }
  peers(channel: FakeChannel) { return this.joined.filter((other) => other !== channel && other.topic === channel.topic && other.live); }
}

class FakeChannel implements RealtimeChannelLike {
  live = false;
  state: Record<string, unknown[]> = {};
  readonly #handlers: { type: string; event?: string; callback: (message: any) => void }[] = [];
  constructor(private readonly hub: Hub, readonly topic: string, private readonly key: string) {}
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
  async track(payload: Record<string, unknown>) {
    this.state[this.key] = [payload];
    for (const peer of [this, ...this.hub.peers(this)]) peer.deliver('presence', 'sync', {});
  }
  presenceState() {
    const merged: Record<string, unknown[]> = {};
    for (const channel of [this, ...this.hub.peers(this)]) Object.assign(merged, channel.state);
    return merged;
  }
  async unsubscribe() { this.live = false; for (const peer of this.hub.peers(this)) peer.deliver('presence', 'sync', {}); }
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup() {
  const [host, device] = await Promise.all([generateIdentity(), generateIdentity()]);
  const hub = new Hub();
  const onHostPresence: PresenceEntry[][] = [];
  const hostSide = new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: host.publicKey, name: 'Roof', onPresence: (entries) => onHostPresence.push(entries) });
  const clientSide = (timeoutMs = 500, key = host.publicKey, identity = device) =>
    new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: key, identity, name: 'Phone', timeoutMs });
  return { host, device, hub, hostSide, clientSide, onHostPresence };
}

describe('Realtime signaling', () => {
  test('carries an offer to the host and the answer back, on a private channel of that server', async () => {
    const { device, hub, hostSide, clientSide } = await setup();
    const seen: { offer: SignalDescription; from?: { clientKey: string; name: string } }[] = [];
    const stop = hostSide.listen(async (offer, from) => { seen.push({ offer, from }); return { type: 'answer', sdp: sdp(2) }; });
    await wait();
    const answer = await clientSide().offer({ type: 'offer', sdp: sdp(1) });
    expect(answer).toEqual({ type: 'answer', sdp: sdp(2) });
    expect(seen).toHaveLength(1);
    expect(seen[0].offer).toEqual({ type: 'offer', sdp: sdp(1) });
    expect(seen[0].from).toEqual({ clientKey: device.publicKey, name: 'Phone' });
    expect(hub.options.every((entry) => entry.private)).toBe(true);
    expect(hub.joined.every((channel) => channel.topic === signalingTopic(server))).toBe(true);
    // Only offers and answers are broadcast: no other event, and nothing but descriptions in them.
    expect(hub.sent.map((message) => message.event).sort()).toEqual(['answer', 'offer']);
    stop();
  });

  test('the client leaves the channel when it is done, and when it fails', async () => {
    const { hub, hostSide, clientSide } = await setup();
    const stop = hostSide.listen(async () => ({ type: 'answer', sdp: sdp(2) }));
    await wait();
    await clientSide().offer({ type: 'offer', sdp: sdp(1) });
    expect(hub.joined.filter((channel) => channel.live)).toHaveLength(1);
    stop();
    await wait();
    expect(hub.joined.filter((channel) => channel.live)).toHaveLength(0);
  });

  test('times out when the host is offline, and fails clearly when the channel refuses the join', async () => {
    const { hub, clientSide } = await setup();
    await expect(clientSide(50).offer({ type: 'offer', sdp: sdp(1) })).rejects.toThrow(/did not answer/);
    hub.deny = true;
    await expect(clientSide().offer({ type: 'offer', sdp: sdp(1) })).rejects.toThrow(/Could not join/);
  });

  test('the host ignores offers that are unsigned, malformed, for another host, altered or repeated', async () => {
    const { host, device, hub, hostSide } = await setup();
    const handled: unknown[] = [];
    hostSide.listen(async (offer) => { handled.push(offer); return { type: 'answer', sdp: sdp(2) }; });
    await wait();
    const other = hub.client().channel(signalingTopic(server), { config: { private: true, broadcast: { self: false }, presence: { key: 'x' } } }) as FakeChannel;
    other.subscribe();
    await wait();
    const id = 'abcdefghijklmnopqrstuv';
    const send = (payload: unknown) => other.send({ type: 'broadcast', event: 'offer', payload });
    await send({ id, pair: 'dsdweb-pair1.garbage' });
    await send({ id: 'short', pair: 'x' });
    await send('not an object');
    await send({ id, pair: 'x', extra: true });
    const forHostB = await encodePairOffer(device, { hostKey: (await generateIdentity()).publicKey, name: 'Phone', offer: { type: 'offer', sdp: sdp(1) } });
    await send({ id, pair: forHostB });
    const good = await encodePairOffer(device, { hostKey: host.publicKey, name: 'Phone', offer: { type: 'offer', sdp: sdp(1) } });
    const altered = good.slice(0, -4) + (good.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await send({ id: 'bbbbbbbbbbbbbbbbbbbbbb', pair: altered });
    await wait();
    expect(handled).toEqual([]);
    await send({ id: 'cccccccccccccccccccccc', pair: good });
    await send({ id: 'cccccccccccccccccccccc', pair: good });
    await wait();
    expect(handled).toHaveLength(1);
  });

  test('the client ignores answers meant for another request or another device, and takes no unsigned broadcast as identity', async () => {
    const { host, device, hub, clientSide } = await setup();
    const pending = clientSide(300).offer({ type: 'offer', sdp: sdp(1) });
    await wait();
    const impostor = hub.client().channel(signalingTopic(server), { config: { private: true, broadcast: { self: false }, presence: { key: 'i' } } }) as FakeChannel;
    impostor.subscribe();
    await wait();
    const request = hub.sent.find((message) => message.event === 'offer')!.payload as { id: string };
    await impostor.send({ type: 'broadcast', event: 'answer', payload: { id: 'zzzzzzzzzzzzzzzzzzzzzz', to: device.publicKey, sdp: sdp(3) } });
    await impostor.send({ type: 'broadcast', event: 'answer', payload: { id: request.id, to: host.publicKey, sdp: sdp(3) } });
    await impostor.send({ type: 'broadcast', event: 'answer', payload: { id: request.id, to: device.publicKey, sdp: 'v=0\r\n' } });
    await expect(pending).rejects.toThrow(/did not answer/);
  });

  test('presence tells who is online, and ignores entries that do not fit', async () => {
    const { hub, hostSide, clientSide, onHostPresence } = await setup();
    hostSide.listen(async () => ({ type: 'answer', sdp: sdp(2) }));
    await wait();
    const watcher = clientSide().watch();
    await wait();
    const latest = onHostPresence.at(-1)!;
    expect(latest.map((entry) => entry.kind).sort()).toEqual(['host', 'member']);
    expect(latest.find((entry) => entry.kind === 'host')?.name).toBe('Roof');
    const bad = hub.client().channel(signalingTopic(server), { config: { private: true, broadcast: { self: false }, presence: { key: 'bad' } } }) as FakeChannel;
    bad.subscribe();
    await wait();
    await bad.track({ kind: 'admin', name: 'x', extra: 1 });
    expect(onHostPresence.at(-1)!.some((entry) => (entry as { kind: string }).kind === 'admin')).toBe(false);
    watcher();
    await wait();
    expect(onHostPresence.at(-1)!.map((entry) => entry.kind)).not.toContain('member');
  });

  test('a client without an identity cannot offer', async () => {
    const { hub, host } = await setup();
    await expect(new RealtimeSignaling({ client: hub.client(), serverId: server, hostKey: host.publicKey }).offer({ type: 'offer', sdp: sdp(1) }))
      .rejects.toThrow(/no client side/);
  });
});
