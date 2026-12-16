// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { HostAudio } from './audio/host-audio';
import { withOpusParams } from './audio/rtc';
import { ClientConnection } from './client';
import { HostConnection } from './host';
import { generateIdentity } from './identity';
import { builtinRoles, type Role } from './permissions';
import { modeAllowsSpectrum, modeAllowsTopic, topics, type BandwidthMode } from './protocol';
import { linkPair } from './testing';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const call = { type: 'call', seq: 1, slots: [{ slot: 0, state: 2, protocol_label: 'P25', tg_id: 100, src_id: 9, tg_text: 'TG 100', enc: false }] };

async function connect(role: Role, mode?: BandwidthMode) {
  const [hostId, clientId] = await Promise.all([generateIdentity(), generateIdentity()]);
  const { host: hostLink, client: clientLink } = linkPair();
  const host = new HostConnection({ link: hostLink, identity: hostId, execute: async () => ({}), authorize: () => role });
  const client = new ClientConnection({ link: clientLink, identity: clientId, pinnedHostKey: hostId.publicKey, ...(mode ? { mode } : {}) });
  const live: string[] = [];
  const names: { id: number; name: string }[][] = [];
  client.onLive(({ topic }) => live.push(topic));
  client.onNames((list) => names.push(list));
  await client.connect();
  return { host, client, live, names, hostLink };
}

describe('bandwidth modes', () => {
  test('the topic and spectrum rules', () => {
    expect(topics.filter((topic) => modeAllowsTopic('full', topic))).toEqual([...topics]);
    expect(topics.filter((topic) => modeAllowsTopic('low', topic))).toEqual(['status', 'system', 'call', 'event']);
    expect(topics.filter((topic) => modeAllowsTopic('audio', topic))).toEqual([]);
    expect(topics.filter((topic) => modeAllowsTopic('text', topic))).toEqual(['status', 'system', 'call', 'event']);
    expect([modeAllowsSpectrum('full'), modeAllowsSpectrum('low'), modeAllowsSpectrum('audio')]).toEqual([true, false, false]);
  });

  test('low mode drops metrics and spectrum on the host, and audio mode drops all live frames', async () => {
    const low = await connect(builtinRoles.operator, 'low');
    expect(low.host.publish('metrics', { type: 'metrics', seq: 1, snr_db: 9 })).toBe(false);
    expect(low.host.publish('call', call)).toBe(true);
    expect(low.host.wantsSpectrum).toBe(false);
    await tick();
    expect(low.live).toEqual(['call']);

    const audio = await connect(builtinRoles.operator, 'audio');
    expect(audio.host.publish('call', call)).toBe(false);
    expect(audio.host.publishSpectrum({ kind: 'spectrum', seq: 0, bins: 'AAAA' })).toBe(false);
    expect(audio.hostLink.spectrum!.sent).toEqual([]);
    expect(audio.host.publishAudible(0, [{ slot: 0, tg_id: 100, enc: false }])).toBe(true);
  });

  test('a client changes mode after connecting, and cannot get more than its role', async () => {
    const full = await connect(builtinRoles.operator);
    expect(full.host.wantsSpectrum).toBe(true);
    full.client.setMode('audio');
    await tick();
    expect(full.host.wantsSpectrum).toBe(false);
    expect(full.host.publish('call', call)).toBe(false);
    full.client.setMode('full');
    await tick();
    expect(full.host.publish('call', call)).toBe(true);

    const listener = await connect(builtinRoles.listener, 'full');
    expect(listener.host.wantsSpectrum).toBe(false);
    expect(listener.host.publishSpectrum({ kind: 'spectrum', seq: 0, bins: 'AAAA' })).toBe(false);
  });

  test('text-only keeps live calls but does not create an audio sink until the client changes mode', async () => {
    const { host, client, live } = await connect(builtinRoles.listener, 'text');
    let opened = 0;
    let closed = 0;
    const mixer = new HostAudio({ manualTick: true, createSink: () => {
      opened++;
      return { track: {} as MediaStreamTrack, write: () => true, close: () => { closed++; } };
    } });
    const detach = mixer.attach(host);
    try {
      expect(opened).toBe(0);
      expect(host.publish('call', call)).toBe(true);
      expect(host.publishAudible(0, [{ slot: 0, tg_id: 100, enc: false }])).toBe(false);
      await tick();
      expect(live).toEqual(['call']);
      client.setMode('low');
      await tick();
      expect(opened).toBe(1);
      client.setMode('text');
      await tick();
      expect(closed).toBe(1);
    } finally { detach(); client.close(); }
  });

  test('the Opus bitrate cap can be set for each negotiation', () => {
    const sdp = 'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;maxaveragebitrate=32000\r\n';
    const low = withOpusParams(sdp, 16_000);
    expect(low).toContain('maxaveragebitrate=16000');
    expect(low).not.toContain('maxaveragebitrate=32000');
    expect(low).toContain('minptime=10');
  });
});

describe('shared names', () => {
  const list = [{ id: 100, name: 'Fire' }, { id: 200, name: 'Police' }, { id: 300, name: '' }];

  test('are limited to the role talkgroups, and not sent to a role with no live view or audio', async () => {
    const feed = await connect({ ...builtinRoles.feed, talkgroups: [200] });
    expect(feed.host.publishNames(list)).toBe(true);
    await tick();
    expect(feed.names).toEqual([[{ id: 200, name: 'Police' }]]);

    const mutedFeed = await connect({ ...builtinRoles.feed, talkgroups: [200], mutedTalkgroups: [200] });
    mutedFeed.host.publishNames(list);
    await tick();
    expect(mutedFeed.names).toEqual([[]]);

    const listener = await connect(builtinRoles.listener);
    listener.host.publishNames(list);
    await tick();
    expect(listener.names).toEqual([[{ id: 100, name: 'Fire' }, { id: 200, name: 'Police' }]]);

    const none = await connect({ name: 'None', permissions: ['history.events'] });
    expect(none.host.publishNames(list)).toBe(false);
  });
});
