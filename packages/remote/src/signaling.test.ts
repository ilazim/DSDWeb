// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { fingerprintFromSdp } from './channel';
import { decodeSignal, encodeSignal, ManualSignaling, maxSignalText, type SignalDescription } from './signaling';

const fingerprint = Array.from({ length: 32 }, (_, index) => (index * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdp = (fp = fingerprint) => [
  'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  `a=fingerprint:sha-256 ${fp}`, 'a=setup:actpass', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  ...Array.from({ length: 6 }, (_, index) => `a=candidate:${index} 1 udp 2113937151 192.168.1.${20 + index} ${54321 + index} typ host generation 0`), '',
].join('\r\n');

describe('fingerprintFromSdp', () => {
  test('normalizes to lowercase hex', () => {
    expect(fingerprintFromSdp(sdp())).toBe(fingerprint.replaceAll(':', '').toLowerCase());
  });

  test('refuses missing, short, weak and conflicting fingerprints', () => {
    expect(() => fingerprintFromSdp('v=0\r\n')).toThrow();
    expect(() => fingerprintFromSdp(sdp('AA:BB'))).toThrow();
    expect(() => fingerprintFromSdp(sdp().replace('sha-256', 'sha-1'))).toThrow();
    const other = fingerprint.replace(/^../, 'FF');
    expect(() => fingerprintFromSdp(`${sdp()}a=fingerprint:sha-256 ${other}\r\n`)).toThrow();
    expect(fingerprintFromSdp(`${sdp()}a=fingerprint:sha-256 ${fingerprint}\r\n`)).toHaveLength(64);
  });
});

describe('connection codes', () => {
  const offer: SignalDescription = { type: 'offer', sdp: sdp() };

  test('round-trip and are compact text', async () => {
    const code = await encodeSignal(offer);
    expect(code).toMatch(/^dsdweb1\.[A-Za-z0-9_-]+$/);
    expect(code.length).toBeLessThan(offer.sdp.length);
    expect(await decodeSignal(code)).toEqual(offer);
  });

  test('survive pasting with line breaks and spaces', async () => {
    const code = await encodeSignal(offer);
    const wrapped = ` ${code.slice(0, 20)}\n${code.slice(20, 50)} \r\n${code.slice(50)} `;
    expect(await decodeSignal(wrapped)).toEqual(offer);
  });

  test('reject other text, a bad payload, an oversized code and a description without a fingerprint', async () => {
    await expect(decodeSignal('hello')).rejects.toThrow();
    await expect(decodeSignal('dsdweb1.AAAA')).rejects.toThrow();
    await expect(decodeSignal(`dsdweb1.${'A'.repeat(maxSignalText)}`)).rejects.toThrow();
    await expect(encodeSignal({ type: 'offer', sdp: 'v=0' })).rejects.toThrow();
    await expect(encodeSignal({ type: 'offer', sdp: sdp() + 'x'.repeat(40_000) })).rejects.toThrow();
  });

  test('reject a decompression bomb', async () => {
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    void writer.write(new Uint8Array(10 * 1024 * 1024)).then(() => writer.close());
    const bytes = new Uint8Array(await new Response(stream.readable).arrayBuffer());
    const code = `dsdweb1.${Buffer.from(bytes).toString('base64url')}`;
    expect(code.length).toBeLessThan(maxSignalText);
    await expect(decodeSignal(code)).rejects.toThrow();
  });
});

describe('ManualSignaling', () => {
  test('carries an offer to the host and the answer back with no network', async () => {
    const host = new ManualSignaling();
    host.listen(async (received) => ({ type: 'answer', sdp: received.sdp.replace('actpass', 'active') }));
    let answerCode = Promise.resolve('');
    const io = new ManualSignaling({
      showOffer: (code) => { answerCode = host.accept(code); },
      readAnswer: () => answerCode,
    });
    const answer = await io.offer({ type: 'offer', sdp: sdp() });
    expect(answer.type).toBe('answer');
    expect(answer.sdp).toContain('a=setup:active');
  });

  test('host refuses an answer code and a client refuses an offer code', async () => {
    const host = new ManualSignaling();
    host.listen(async (received) => ({ type: 'answer', sdp: received.sdp }));
    await expect(host.accept(await encodeSignal({ type: 'answer', sdp: sdp() }))).rejects.toThrow();
    const client = new ManualSignaling({ showOffer: () => undefined, readAnswer: async () => encodeSignal({ type: 'offer', sdp: sdp() }) });
    await expect(client.offer({ type: 'offer', sdp: sdp() })).rejects.toThrow();
  });

  test('host refuses offers when it is not listening', async () => {
    const host = new ManualSignaling();
    await expect(host.accept(await encodeSignal({ type: 'offer', sdp: sdp() }))).rejects.toThrow();
    const stop = host.listen(async (received) => ({ type: 'answer', sdp: received.sdp }));
    stop();
    await expect(host.accept(await encodeSignal({ type: 'offer', sdp: sdp() }))).rejects.toThrow();
  });
});
