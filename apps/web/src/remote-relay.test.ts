// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from 'vitest';
import { optionalRelay } from './remote-relay';

const relay = {
  urls: ['turn:relay.example.test:3478?transport=udp', 'turns:relay.example.test:5349?transport=tcp'] as [string, string],
  username: `9999999999:${'a'.repeat(64)}`, credential: `${'A'.repeat(27)}=`,
};

test('uses only the two advertised TURN transports and ignores absent, failed and malformed replies', async () => {
  const { signal } = new AbortController();
  expect(await optionalRelay(async () => relay, signal)).toEqual(relay);
  expect(await optionalRelay(async () => null, signal)).toBeUndefined();
  expect(await optionalRelay(async () => { throw new Error('missing RPC'); }, signal)).toBeUndefined();
  expect(await optionalRelay(async () => ({ ...relay, urls: ['stun:example.test', relay.urls[1]] }), signal)).toBeUndefined();
  expect(await optionalRelay(async () => ({ ...relay, urls: [relay.urls[0], 'turns:other.test:5349?transport=tcp'] }), signal)).toBeUndefined();
  expect(await optionalRelay(async () => ({ ...relay, credential: 'invalid' }), signal)).toBeUndefined();
});

test('bounds a stalled TURN RPC and still honors a cancelled connection', async () => {
  // Stub the native timeout, which is not driven by Vitest's fake timers.
  const timeout = new AbortController();
  const timeoutSignal = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  const connection = new AbortController();
  const load = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    const stalled = optionalRelay(load, connection.signal);
    expect(timeoutSignal).toHaveBeenCalledWith(2000);
    timeout.abort();
    expect(await stalled).toBeUndefined();

    timeoutSignal.mockReturnValue(new AbortController().signal);
    const cancelled = optionalRelay(load, connection.signal);
    connection.abort();
    await expect(cancelled).rejects.toThrow(/aborted/i);
  } finally { timeoutSignal.mockRestore(); }
});
