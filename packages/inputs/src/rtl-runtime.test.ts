// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { closeRing, createRing, ringReader } from '@dsdweb/channelizer/ring';
import type { OpenRadio } from './rtl-device';
import { runRadio, type RtlMessage, type RtlSetting, type RtlWorkerStart } from './rtl-runtime';
import { rtlSlot } from './rtl-transport';

const headerBytes = 40;
const iqCapacity = 1 << 20;

async function until(condition: () => boolean) {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 4));
  expect(condition()).toBe(true);
}

function harness(extra: Partial<RtlWorkerStart> = {}, configure?: (radio: OpenRadio['radio']) => void) {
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
      const bytes = new Uint8Array(1024);
      bytes.set([1, 2, 3, 4, 128, 255]);
      return { status: 'ok', data: new DataView(bytes.buffer) };
    },
  } as unknown as USBDevice;
  const radio = {
    async setCenterFrequency(hz: number) { return hz; },
    async setSampleRate(rate: number) { return rate + 1; },
    async setFrequencyCorrection(value: number) { applied.push(value); },
    async setGain() {}, async enableBiasTee() {}, async setDirectSamplingMethod() {}, async resetBuffer() {},
    async close() {},
  };
  configure?.(radio);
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
    const before = messages.filter(message => message.type === 'status').length;
    push(code, value);
    await until(() => messages.filter(message => message.type === 'status').length > before);
  };
  const stop = async () => { Atomics.store(header, rtlSlot.state, 2); await run; };
  return { push, send, settle, stop, applied, lastPpm, messages, iq: new Uint8Array(memory, headerBytes, iqCapacity) };
}

it.each(['tune', 'reset-buffer'] as const)('identifies a recovered %s fault without exporting the device values', async failure => {
  const secret = 'private-radio-value';
  let fail = false;
  let failed = false;
  const fault = () => {
    if (!fail || failed) return;
    failed = true;
    throw new Error(`USB write error code -9: ${secret}`);
  };
  const h = harness({}, radio => {
    if (failure === 'tune') radio.setCenterFrequency = async hz => { fault(); return hz; };
    else radio.resetBuffer = async () => { fault(); };
  });
  const diagnostics = () => h.messages.flatMap(message => message.type === 'control-diagnostic' ? [message.diagnostic] : []);
  try {
    await until(() => diagnostics().some(entry => entry.operation === 'initial-tune'));
    fail = true;
    h.push(1, 390_811_123);
    await until(() => diagnostics().some(entry => entry.operation === 'retune'));
    const retune = diagnostics().find(entry => entry.operation === 'retune')!;
    expect(retune).toMatchObject({ outcome: 'applied', retries: 1, reopens: 1, startedAtMs: expect.any(Number) });
    expect(retune.durationMs).toBeGreaterThanOrEqual(140);
    expect(retune.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'drain', attempt: 0 }),
      expect.objectContaining({ stage: failure, fault: 'pipe-error', attempt: 0 }),
      expect.objectContaining({ stage: 'reopen', attempt: 1 }),
      expect.objectContaining({ stage: 'restore-settings', attempt: 1 }),
      expect.objectContaining({ stage: 'tune', attempt: 1 }),
      expect.objectContaining({ stage: 'reset-buffer', attempt: 1 }),
    ]));
    expect(JSON.stringify(retune)).not.toMatch(/390811123|private-radio-value/);
  } finally { await h.stop(); }
});

it('taps unchanged USB bytes with applied rate and physical centre, independently of the legacy ring', async () => {
  const rawTap = createRing('cu8', 1, 512);
  const reader = ringReader(rawTap);
  const h = harness({ rawTap });
  try {
    await until(() => reader.droppedSamples > 0);
    const blocks: Array<{ samplePos: number; epoch: number; gap: boolean; rateHz: number; centerHz: number }> = [];
    const read = () => reader.read((data, info) => {
      expect([...data.subarray(0, 6)]).toEqual([1, 2, 3, 4, 128, 255]);
      blocks.push(info);
    });
    expect(read()).toBe(true);
    expect([...h.iq.subarray(12, 18)]).toEqual([1, 2, 3, 4, 128, 255]);
    expect(blocks[0]).toMatchObject({ samplePos: 0, gap: true, rateHz: 1_152_001, centerHz: 390_738_000 });
    await until(() => blocks.length >= 2 || read());
    expect(blocks[1]).toMatchObject({ epoch: blocks[0].epoch, gap: true });
    expect(blocks[1].samplePos).toBeGreaterThan(512);
    const droppedBeforeRetune = reader.droppedSamples;
    await h.settle(1, 390_800_000);
    await until(() => { read(); return blocks.at(-1)?.centerHz === 390_800_000; });
    const retuned = blocks.at(-1)!;
    expect(retuned).toMatchObject({ gap: true, epoch: blocks[0].epoch + 1 });
    // The old epoch can still occupy the slot when new bytes arrive. Only tap drops can
    // advance the first surviving block beyond zero in the new epoch.
    expect(retuned.samplePos).toBeLessThanOrEqual(reader.droppedSamples - droppedBeforeRetune);
  } finally {
    await h.stop();
  }
  expect(reader.closed).toBe(true);
});

it('captures directly at the applied physical center and rate with no decoder transport', async () => {
  const rawTap = createRing('cu8', 2, 512);
  const reader = ringReader(rawTap);
  const centerHz = 600_275_000;
  const sampleRate = 1_024_000;
  const radio: OpenRadio['radio'] = {
    setCenterFrequency: vi.fn(async hz => hz - 65),
    setSampleRate: vi.fn(async rate => rate + 1),
    setFrequencyCorrection: vi.fn(async () => {}),
    setGain: vi.fn(async () => {}), enableBiasTee: vi.fn(async () => {}), setDirectSamplingMethod: vi.fn(async () => {}),
    resetBuffer: vi.fn(async () => {}), close: vi.fn(async () => {}),
  };
  let opened = true;
  const device = {
    get opened() { return opened; },
    async close() { opened = false; },
    async transferIn() {
      await new Promise(resolve => setTimeout(resolve, 2));
      return { status: 'ok', data: new DataView(Uint8Array.of(40, 60, 140, 160).buffer) };
    },
  } as unknown as USBDevice;
  const messages: RtlMessage[] = [];
  const run = runRadio({ serialNumber: 'fake', sampleRate, ppm: 9, rawTap, fixed: { centerHz, gainDb: 17, biasTee: true } },
    device, message => messages.push(message), async () => ({ tuner: 'R820T', radio, async setDigitalAgc() {} }));
  try {
    await until(() => reader.droppedSamples > 0);
    expect(reader.read((data, info) => {
      expect([...data]).toEqual([40, 60, 140, 160]);
      expect(info).toMatchObject({ samplePos: 0, gap: true, rateHz: sampleRate + 1, centerHz: centerHz - 65 });
    })).toBe(true);
    expect(messages).toContainEqual({ type: 'ready' });
    expect(radio.setCenterFrequency).toHaveBeenCalledExactlyOnceWith(centerHz);
    expect(radio.setFrequencyCorrection).toHaveBeenCalledExactlyOnceWith(9);
    expect(radio.setGain).toHaveBeenCalledExactlyOnceWith(17);
    expect(radio.enableBiasTee).toHaveBeenCalledExactlyOnceWith(true);
  } finally {
    closeRing(rawTap);
    await run;
  }
  expect(opened).toBe(false);
});

describe('rtl_tcp frequency correction (0x05)', () => {
  it('programs the startup PPM once and does not rewrite it before a retune', async () => {
    const correction = 46;
    let writes = 0;
    const h = harness({ ppm: correction, autoPpm: true }, radio => {
      const apply = radio.setFrequencyCorrection;
      radio.setFrequencyCorrection = async value => {
        if (++writes === 2 && value === correction) throw new DOMException('controlTransferOut transfer error', 'NetworkError');
        await apply(value);
      };
    });
    try {
      await until(() => h.messages.some(message => message.type === 'control-diagnostic' && message.diagnostic.operation === 'initial-tune'));
      await h.settle(5, correction);
      await h.settle(5, correction);
      await h.settle(1, 390_811_123);
      expect(h.applied).toEqual([correction]);
      expect(h.messages).toContainEqual(expect.objectContaining({ type: 'control-diagnostic', diagnostic: expect.objectContaining({
        operation: 'retune', retries: 0, reopens: 0, outcome: 'applied',
      }) }));
      await h.settle(5, correction + 1);
      expect(h.applied).toEqual([correction, correction + 1]);
      expect(h.lastPpm()).toBe(correction + 1);
      await h.send('ppm', correction + 1);
      await h.settle(5, correction + 2);
      expect(h.applied).toEqual([correction, correction + 1]);
    } finally { await h.stop(); }
  });

  it('reapplies a changed PPM after a retryable control-transfer fault', async () => {
    let failed = false;
    const h = harness({ ppm: 46, autoPpm: true }, radio => {
      const apply = radio.setFrequencyCorrection;
      radio.setFrequencyCorrection = async value => {
        if (value === 47 && !failed) {
          failed = true;
          throw new DOMException('controlTransferOut transfer error', 'NetworkError');
        }
        await apply(value);
      };
    });
    try {
      await until(() => h.messages.some(message => message.type === 'control-diagnostic' && message.diagnostic.operation === 'initial-tune'));
      await h.settle(5, 46);
      h.push(5, 47);
      await until(() => h.lastPpm() === 47);
      await h.settle(5, 47);
      expect(h.applied).toEqual([46, 46, 47]);
      expect(h.lastPpm()).toBe(47);
      expect(h.messages).toContainEqual(expect.objectContaining({ type: 'control-diagnostic', diagnostic: expect.objectContaining({
        operation: 'ppm', retries: 1, reopens: 1, outcome: 'applied',
      }) }));
    } finally { await h.stop(); }
  });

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
