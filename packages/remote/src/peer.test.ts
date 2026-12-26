// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, test, vi } from 'vitest';
import { acceptOffer, createClientOffer, internetRtcConfig } from './peer';

const relayServer = { urls: ['turn:relay.example.test:3478?transport=udp', 'turns:relay.example.test:5349?transport=tcp'],
  username: '1234567890:test', credential: 'fake' };
const sdp = `v=0\r\na=fingerprint:sha-256 ${Array.from({ length: 32 }, () => 'AA').join(':')}\r\n`;
const direct = 'a=candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host\r\n';
const relayed = 'a=candidate:2 1 udp 1677734911 198.51.100.1 5000 typ relay\r\n';

class GatheringPeer extends EventTarget {
  connectionState = 'new';
  iceGatheringState = 'gathering';
  localDescription = { sdp: sdp + direct };
  createDataChannel() { return new EventTarget(); }
  async createOffer() { return { type: 'offer', sdp }; }
  async createAnswer() { return { type: 'answer', sdp }; }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  gatherRelay() {
    this.localDescription.sdp += relayed;
    this.iceGatheringState = 'complete';
    this.dispatchEvent(new Event('icegatheringstatechange'));
  }
  close() {
    this.connectionState = 'closed';
    this.dispatchEvent(new Event('connectionstatechange'));
  }
}

afterEach(() => vi.useRealTimers());

test('both non-trickle descriptions carry late relay candidates without forcing relay', async () => {
  vi.useFakeTimers();
  const client = new GatheringPeer();
  const host = new GatheringPeer();
  const makeClient = vi.fn((_config?: RTCConfiguration) => client as unknown as RTCPeerConnection);
  const makeHost = vi.fn((_config?: RTCConfiguration) => host as unknown as RTCPeerConnection);
  const connecting = createClientOffer({ rtcConfig: internetRtcConfig, relayServer, createPeer: makeClient });
  await vi.advanceTimersByTimeAsync(4000);
  client.gatherRelay();
  const { offer, cancel } = await connecting;
  expect(offer.sdp).toBe(sdp + direct + relayed);
  const answering = acceptOffer(offer, { rtcConfig: internetRtcConfig, relayServer, createPeer: makeHost });
  await vi.advanceTimersByTimeAsync(4000);
  host.gatherRelay();
  expect((await answering).answer.sdp).toBe(sdp + direct + relayed);
  const config = { iceServers: [...internetRtcConfig.iceServers!, relayServer] };
  expect(makeClient).toHaveBeenCalledExactlyOnceWith(config);
  expect(makeHost).toHaveBeenCalledExactlyOnceWith(config);
  cancel();
  host.close();
});

test('a stalled TURN gather sends direct candidates; an unsupported TURN config falls back to STUN', async () => {
  vi.useFakeTimers();
  const stalled = new GatheringPeer();
  const connecting = createClientOffer({ rtcConfig: internetRtcConfig, relayServer, createPeer: () => stalled as unknown as RTCPeerConnection });
  await vi.advanceTimersByTimeAsync(5000);
  expect((await connecting).offer.sdp).toBe(sdp + direct);

  const unsupported = new GatheringPeer();
  const createPeer = vi.fn((config?: RTCConfiguration) => {
    if (config !== internetRtcConfig) throw new DOMException('unsupported transport', 'NotSupportedError');
    return unsupported as unknown as RTCPeerConnection;
  });
  const answering = acceptOffer({ type: 'offer', sdp }, { rtcConfig: internetRtcConfig, relayServer, createPeer });
  await vi.advanceTimersByTimeAsync(3000);
  expect((await answering).answer.sdp).toBe(sdp + direct);
  expect(createPeer).toHaveBeenCalledTimes(2);
  expect(createPeer).toHaveBeenLastCalledWith(internetRtcConfig);
  stalled.close();
  unsupported.close();
});
