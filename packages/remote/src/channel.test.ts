// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import { wrapDataChannel } from './channel';

class FakeChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  send() { /* not used */ }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
  receive(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })); }
}
const fake = () => new FakeChannel();
const wrap = (channel: FakeChannel) => wrapDataChannel(channel as unknown as RTCDataChannel);

describe('wrapDataChannel', () => {
  test('messages that arrive before the first listener are delivered to it, in order', async () => {
    const channel = fake();
    const wrapper = wrap(channel);
    channel.receive('hello');
    channel.receive('second');
    const seen: unknown[] = [];
    wrapper.onMessage((data) => seen.push(data));
    await Promise.resolve();
    channel.receive('later');
    expect(seen).toEqual(['hello', 'second', 'later']);
  });

  test('wrapping early and again later is the same wrapper, and nothing is delivered twice', async () => {
    const channel = fake();
    const first = wrap(channel);
    channel.receive('hello');
    const second = wrap(channel);
    expect(second).toBe(first);
    const seen: unknown[] = [];
    second.onMessage((data) => seen.push(data));
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual(['hello']);
  });

  test('the buffer of early messages is bounded', async () => {
    const channel = fake();
    const wrapper = wrap(channel);
    for (let i = 0; i < 1000; i++) channel.receive(i);
    const seen: unknown[] = [];
    wrapper.onMessage((data) => seen.push(data));
    await Promise.resolve();
    expect(seen.length).toBe(64);
    expect(seen[0]).toBe(0);
  });
});
