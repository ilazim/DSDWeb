// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { OpenRadio } from './rtl-device';
import { runRadio, type RtlMessage, type RtlSetting, type RtlWorkerStart } from './rtl-runtime';
import { rtlSlot } from './rtl-transport';

const headerBytes = 40;
const iqCapacity = 1 << 20;

async function until(condition: () => boolean) {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 4));
  expect(condition()).toBe(true);
}

function harness(extra: Partial<RtlWorkerStart> = {}) {
  const memory = new SharedArrayBuffer(headerBytes + iqCapacity + 1024);
  const header = new Int32Array(memory, 0, 10);
  const commands = new Uint8Array(memory, headerBytes + iqCapacity, 1024);
  const start: RtlWorkerStart = { memory, pointer: 0, serialNumber: null, sampleRate: 1_152_000, ...extra };
  const settings: RtlSetting[] = [];
  const messages: RtlMessage[] = [];
  const applied: number[] = [];
  const state = { opened: true };
  const device = {
    get opened() { return state.opened; },
    async close() { state.opened = false; },
    async transferIn() {
      await new Promise(resolve => setTimeout(resolve, 2));
      return { status: 'ok', data: new DataView(new Uint8Array(1024).buffer) };
    },
  } as unknown as USBDevice;
  const radio = {
    async setCenterFrequency(hz: number) { return hz; },
    async setSampleRate(rate: number) { return rate; },
    async setFrequencyCorrection(value: number) { applied.push(value); },
    async setGain() {}, async enableBiasTee() {}, async setDirectSamplingMethod() {}, async resetBuffer() {},
    async close() {},
  };
  const open = async () => ({ tuner: 'R820T', setDigitalAgc: async () => {}, radio }) as unknown as OpenRadio;
  const push = (code: number, value: number) => {
    const write = Atomics.load(header, rtlSlot.cmdWrite);
    const word = new DataView(new ArrayBuffer(5));
    word.setUint8(0, code);
    word.setInt32(1, value);
    for (let i = 0; i < 5; i++) commands[(write + i) % commands.length] = word.getUint8(i);
    Atomics.store(header, rtlSlot.cmdWrite, write + 5);
  };
  const lastPpm = () => [...messages].reverse().flatMap(m => m.type === 'status' ? [m.status.ppm] : [])[0];
  const run = runRadio(start, device, message => messages.push(message), open, settings);
  push(2, 1_152_000);
  push(1, 390_738_000);
  const send = async (key: RtlSetting['key'], value: RtlSetting['value']) => {
    const id = settings.length + messages.length + 1;
    settings.push({ id, key, value });
    await until(() => messages.some(m => m.type === 'applied' && m.id === id));
  };
  const settle = async (code: number, value: number) => {
    const before = messages.length;
    push(code, value);
    await until(() => messages.length > before);
  };
  const stop = async () => { Atomics.store(header, rtlSlot.state, 2); await run; };
  return { push, send, settle, stop, applied, lastPpm };
}

describe('rtl_tcp frequency correction (0x05)', () => {
  it('applies decoder corrections and reports them in status', async () => {
    const h = harness({ ppm: 40 });
    await h.settle(5, 41);
    expect(h.applied).toEqual([41]);
    expect(h.lastPpm()).toBe(41);
    await h.stop();
  });

  it('keeps a manual PPM against decoder resends while auto-PPM is off', async () => {
    const h = harness();
    await h.send('ppm', 45);
    await h.settle(5, 40);
    expect(h.applied).toEqual([45]);
    expect(h.lastPpm()).toBe(45);
    await h.stop();
  });

  it('lets auto-PPM updates through, and a manual PPM wins and turns auto off', async () => {
    const h = harness({ autoPpm: true });
    await h.send('ppm', 45);
    await h.send('autoPpm', true);
    await h.settle(5, 46);
    expect(h.lastPpm()).toBe(46);
    await h.send('ppm', 30);
    await h.settle(5, 46);
    expect(h.applied).toEqual([45, 46, 30]);
    expect(h.lastPpm()).toBe(30);
    await h.stop();
  });
});
