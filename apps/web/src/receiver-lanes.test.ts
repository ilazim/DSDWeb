// SPDX-License-Identifier: GPL-3.0-or-later
import type { Source } from '@dsdweb/channelizer';
import type { EngineExit, StartOptions } from '@dsdweb/engine';
import type { ApiTelemetry, ApiWelcome, TaggedPcmBlock, TypedGrant, VoiceCallEvent } from '@dsdweb/shared';
import type { SchedulerEvent } from '@dsdweb/trunking';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runReceiverLanes, type ReceiverLaneOptions } from './receiver-lanes';
import { runFixedLanes } from './multi-vfo';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; vi.useRealTimers(); });

const capture = { centerHz: 850_000_000, rateHz: 1_152_000, epoch: 2 };
const grant = (change: Partial<TypedGrant> = {}): TypedGrant => ({
  id: '1', site: 'dmr:1:2:3', freqHz: 850_100_000, slot: 0, protocol: 'dmr', kind: 'group',
  tg: 100, src: 501, enc: false, emergency: false, update: false, atMs: Date.now(), ...change,
});

function setup(createVoice?: ReceiverLaneOptions['createVoice']) {
  let receiver: ((message: ApiTelemetry<'grant' | 'system'>) => void) | undefined;
  let sourceListener: ((source: Source) => void) | undefined;
  let exit: (() => void) | undefined;
  const connectDecoder = vi.fn<ReceiverLaneOptions['channelizer']['connectDecoder']>(async () => {});
  const disconnectDecoder = vi.fn<ReceiverLaneOptions['channelizer']['disconnectDecoder']>(async () => {});
  const voices: ReturnType<typeof voice>[] = [];
  const onEvent = vi.fn<(event: SchedulerEvent) => void>();
  const onPcm = vi.fn<NonNullable<ReceiverLaneOptions['onPcm']>>();
  const onError = vi.fn();
  function voice() {
    let options!: StartOptions;
    let stopped: ((exit: EngineExit) => void) | undefined;
    return {
      get options() { return options; },
      complexRing: { memory: new SharedArrayBuffer(32), pointer: 0 },
      start: vi.fn(async (next: StartOptions): Promise<ApiWelcome> => {
        options = next;
        return { type: 'welcome', protocol: 1, auth_required: false, commands: 0, max_line: 4096, topics: [] };
      }),
      stop: vi.fn(async () => {}),
      resetVoice: vi.fn(async () => {}),
      onExit(listener: (exit: EngineExit) => void) { stopped = listener; return () => { stopped = undefined; }; },
      crash() { stopped?.({ code: 1, stopped: false, error: 'voice failed' }); },
    };
  }
  const lanes = runReceiverLanes({
    control: {
      subscribe(_topics, listener) { receiver = listener as typeof receiver; return () => { receiver = undefined; }; },
      onExit(listener) { exit = () => listener({ code: 0, stopped: true }); return () => { exit = undefined; }; },
    },
    channelizer: {
      source: undefined, onSource(listener) { sourceListener = listener; return () => { sourceListener = undefined; }; },
      closed: new Promise(() => {}), close: vi.fn(), connectDecoder, disconnectDecoder,
    },
    createVoice: createVoice ?? (() => { const engine = voice(); voices.push(engine); return engine; }), onEvent, onPcm, onError,
  });
  cleanup = lanes.stop;
  return { ...lanes, voices, connectDecoder, disconnectDecoder, onEvent, onPcm, onError,
    tune: (source = capture) => sourceListener?.(source), feed: (value = grant()) => receiver?.({ type: 'grant', grant: value }),
    system: (value: ApiTelemetry<'system'>) => receiver?.(value), exit: () => exit?.(), voice };
}

function setupFixed(frequencies: number[], failStart = -1) {
  let sourceListener: ((source: Source) => void) | undefined;
  const sample = { ...capture, rateHz: 1_024_000 };
  const connectDecoder = vi.fn<ReceiverLaneOptions['channelizer']['connectDecoder']>(async () => {});
  const disconnectDecoder = vi.fn<ReceiverLaneOptions['channelizer']['disconnectDecoder']>(async () => {});
  const onLanes = vi.fn<Parameters<typeof runFixedLanes>[0]['onLanes']>();
  const onPcm = vi.fn<Parameters<typeof runFixedLanes>[0]['onPcm']>();
  const onFailure = vi.fn();
  const voices: { options?: StartOptions; stop(): Promise<void> }[] = [];
  const session = runFixedLanes({ frequencies, plan: { tunerHz: sample.centerHz, rateHz: sample.rateHz },
    channelizer: {
      source: undefined, onSource(listener) { sourceListener = listener; return () => { sourceListener = undefined; }; },
      closed: new Promise(() => {}), close: vi.fn(), connectDecoder, disconnectDecoder,
    },
    createVoice() {
      const index = voices.length;
      const handle: typeof voices[number] = { stop: vi.fn(async () => {}) };
      voices.push(handle);
      return { ...handle,
        complexRing: { memory: new SharedArrayBuffer(64), pointer: 0 },
        start: async options => {
          handle.options = options;
          if (index === failStart) throw new Error('Browser could not allocate the decoder');
          return { type: 'welcome', protocol: 1, auth_required: false, commands: 0, max_line: 4096, topics: [] };
        },
        resetVoice: async () => {}, onExit: () => () => {},
      };
    }, onCapture: vi.fn(), onLanes, onPcm, onFailure,
  });
  cleanup = session.stop;
  return { sample, tune: (next = sample) => sourceListener?.(next), voices, onLanes, onPcm, onFailure, connectDecoder, disconnectDecoder };
}

function send(options: StartOptions, change: Partial<VoiceCallEvent> = {}) {
  if (options.input.kind !== 'complex-ring') throw new Error('Expected voice lane');
  const event: VoiceCallEvent = { lane: options.input.lane, generation: 1, slot: 0, callId: 'voice-0', state: 'start',
    tg: 100, src: 501, enc: false, decryptable: false, algid: null, kid: null, atMs: Date.now(), ...change };
  options.onVoiceCall?.(event);
  return (overrides: Partial<TaggedPcmBlock> = {}) => options.onTaggedPcm?.({ lane: event.lane, generation: event.generation,
    slot: event.slot, callId: event.callId, samplePos: 240, samples: new Int16Array(160), ...overrides });
}

describe('fixed conventional VFOs', () => {
  it('assigns every carrier without grants and keeps simultaneously occupied slots and generations separate', async () => {
    const frequencies = Array.from({ length: 14 }, (_, i) => 850_050_000 + i * 12_500);
    const h = setupFixed(frequencies);
    expect(h.voices).toHaveLength(0);
    h.tune();
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledTimes(frequencies.length));
    expect(h.onLanes.mock.lastCall![0].every(row => row.state === 'Ready')).toBe(true);
    const first = send(h.voices[0].options!, { callId: 'carrier-1-slot-1' });
    send(h.voices[0].options!, { callId: 'carrier-1-slot-2', slot: 1, tg: 200 })();
    send(h.voices[1].options!, { callId: 'carrier-2-slot-1', tg: 300 })();
    first();
    first({ slot: 1 });
    send(h.voices[2].options!, { callId: 'unknown', enc: null })();
    expect(h.onPcm.mock.calls.map(([, call]) => [call.lane, call.slot, call.tg])).toEqual([
      [`vfo-${frequencies[0]}`, 1, 200], [`vfo-${frequencies[1]}`, 0, 300], [`vfo-${frequencies[0]}`, 0, 100],
    ]);
    h.tune({ ...h.sample, epoch: h.sample.epoch + 1, centerHz: h.sample.centerHz + 75 });
    first();
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledTimes(2 * frequencies.length));
    expect(h.voices).toHaveLength(frequencies.length);
    expect(h.onLanes.mock.lastCall![0].every(row => !row.calls.length)).toBe(true);
    expect(h.onPcm).toHaveBeenCalledTimes(3);
    send(h.voices[0].options!, { generation: 2, callId: 'new-epoch' })();
    expect(h.onPcm).toHaveBeenCalledTimes(4);
  });

  it('refuses an applied center that pushes a carrier into DC even if its nominal plan fits', () => {
    const h = setupFixed([850_022_500, 850_300_000]);
    h.tune({ ...h.sample, centerHz: h.sample.centerHz + 1 });
    expect(h.onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('cannot fit every VFO') }));
    expect(h.voices).toHaveLength(0);
  });

  it('refuses an applied rate outside the hardware rounding tolerance', () => {
    const h = setupFixed([850_050_000]);
    h.tune({ ...h.sample, rateHz: h.sample.rateHz + 9 });
    expect(h.onFailure).toHaveBeenCalledOnce();
    expect(h.voices).toHaveLength(0);
  });

  it('reports per-carrier startup failures while other decoders still become ready', async () => {
    const h = setupFixed([850_050_000, 850_150_000], 0);
    h.tune();
    await vi.waitFor(() => expect(h.onLanes.mock.lastCall?.[0]).toEqual([
      expect.objectContaining({ freqHz: 850_050_000, state: 'Failed', error: 'Browser could not allocate the decoder' }),
      expect.objectContaining({ freqHz: 850_150_000, state: 'Ready' }),
    ]));
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(h.connectDecoder).toHaveBeenCalledTimes(1);
  });
});

describe('receiver span lifecycle', () => {
  it('allocates every admitted carrier and shares one decoder for both TDMA slots', async () => {
    const h = setup();
    h.feed();
    expect(h.voices).toHaveLength(0);
    h.tune();
    h.feed();
    h.feed(grant({ slot: 1, tg: 101 }));
    for (let i = 1; i <= 12; i++) h.feed(grant({ freqHz: 850_100_000 + i * 12_500 }));
    h.feed(grant({ freqHz: 851_000_000 }));
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledTimes(13));
    expect(h.voices).toHaveLength(13);
    expect(h.voices[0].resetVoice).toHaveBeenCalledExactlyOnceWith(1, undefined);
    expect(h.onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'outOfSpan' }));
    const first = h.voices[0].options;
    send(first, { slot: 1, callId: 'voice-1', tg: 101 })();
    const pcm = send(first);
    pcm();
    pcm({ slot: 1 });
    pcm({ generation: 2 });
    expect(h.onPcm.mock.calls.map(([, call]) => [call.slot, call.tg])).toEqual([[1, 101], [0, 100]]);
    expect(new Set(h.onPcm.mock.calls.map(([, call]) => call.callId)).size).toBe(2);
    h.exit();
    await h.stop();
    expect(h.voices.every(engine => engine.stop.mock.calls.length === 1)).toBe(true);
  });

  it('keeps PCM alive without metadata updates and drops old slot identity after supersession', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.tune();
    h.feed();
    h.feed(grant({ slot: 1, tg: 101 }));
    await vi.advanceTimersByTimeAsync(1);
    const { options } = h.voices[0];
    const pcm = send(options);
    const other = send(options, { slot: 1, callId: 'voice-1', tg: 101 });
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(400);
      pcm(); other();
    }
    expect(h.onEvent.mock.calls.filter(([event]) => event.type === 'callEnd')).toHaveLength(0);
    h.feed(grant({ tg: 102 }));
    h.onPcm.mockClear();
    pcm();
    send(options, { state: 'end' })();
    send(options, { tg: 102, callId: 'replacement' })();
    other();
    expect(h.onPcm.mock.calls.map(([, call]) => [call.slot, call.tg])).toEqual([[0, 102], [1, 101]]);
    expect(h.voices[0].resetVoice).toHaveBeenCalledTimes(1);
  });

  it('disconnects idle lanes, reuses a warm decoder, and retires all lanes on a new capture epoch', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.setPolicy({ hangtimeMs: 0 });
    h.tune();
    h.feed();
    await vi.advanceTimersByTimeAsync(1);
    const decoder = h.voices[0];
    send(decoder.options)();
    send(decoder.options, { state: 'end' });
    await vi.advanceTimersByTimeAsync(1);
    expect(h.disconnectDecoder).toHaveBeenCalledTimes(1);
    expect(decoder.stop).not.toHaveBeenCalled();
    h.feed(grant({ freqHz: 850_200_000 }));
    await vi.advanceTimersByTimeAsync(1);
    expect(h.voices).toHaveLength(1);
    expect(decoder.resetVoice).toHaveBeenLastCalledWith(2, undefined);
    h.tune({ ...capture, epoch: 3 });
    expect(decoder.stop).toHaveBeenCalledTimes(1);
    h.feed();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.voices).toHaveLength(2);
    expect(h.connectDecoder.mock.calls.at(-1)).toEqual(['lane-2', 850_100_000, 3, 1, h.voices[1].complexRing]);
  });

  it('does not fail a new carrier when the retired assignment acknowledges with an error', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.setPolicy({ hangtimeMs: 0 });
    h.tune();
    h.feed();
    await vi.advanceTimersByTimeAsync(1);
    const decoder = h.voices[0];
    const retired = send(decoder.options);
    retired();
    send(decoder.options, { state: 'end' });
    await vi.advanceTimersByTimeAsync(1);

    let rejectReset!: (error: Error) => void;
    decoder.resetVoice.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectReset = reject; }));
    h.feed(grant({ freqHz: 850_200_000, tg: 200 }));
    await vi.advanceTimersByTimeAsync(1);
    h.setPolicy({ hold: 300 });
    h.feed(grant({ freqHz: 850_300_000, tg: 300 }));
    rejectReset(new Error('Retired voice assignment failed'));
    await vi.advanceTimersByTimeAsync(1);

    expect(h.onError).not.toHaveBeenCalled();
    expect(h.voices).toHaveLength(1);
    expect(h.connectDecoder.mock.calls.map(args => args.slice(0, 4))).toEqual([
      ['lane-1', 850_100_000, 2, 1], ['lane-1', 850_300_000, 2, 3],
    ]);
    retired();
    send(decoder.options, { generation: 3, tg: 300, callId: 'new-carrier' })();
    expect(h.onPcm.mock.calls.map(([, call]) => call.tg)).toEqual([100, 300]);
  });

  it('passes the selected control decoder’s matching P25 identity to its Phase 2 voice lane', async () => {
    const h = setup();
    h.tune();
    const voice = grant({ site: 'p25:BEE00:C7B:1:14', protocol: 'p25p2' });
    h.feed(voice);
    expect(h.onEvent).toHaveBeenCalledWith({ type: 'blocked', grant: voice, reason: 'missing-seed' });
    h.system({ type: 'system', seq: 1, synctype: 0, identity: { family: 2, system_type: 'p25_trunked',
      wacn: 0xbee00, sysid: 0xc7b, nac: 0x293, rfss: 1, site: 14 } });
    h.feed(grant({ site: 'p25:BEE00:C7B:1:14', protocol: 'p25p2' }));
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledOnce());
    expect(h.voices[0].options).toMatchObject({ mode: 'p25-phase2', modulation: 'cqpsk' });
    expect(h.voices[0].resetVoice).toHaveBeenCalledExactlyOnceWith(1, 0xbee00c7b293);
  });

  it('keeps the sibling slot alive when a local skip suppresses repeated grants', async () => {
    const h = setup();
    h.tune();
    h.feed();
    h.feed(grant({ slot: 1, tg: 101 }));
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledOnce());
    const { options } = h.voices[0];
    const pcm = send(options);
    const sibling = send(options, { slot: 1, callId: 'voice-1', tg: 101 });
    pcm();
    const callId = h.onPcm.mock.calls[0][1].callId;
    h.skip(callId);
    h.feed(grant({ update: true }));
    h.onPcm.mockClear();
    pcm(); sibling();
    expect(h.onPcm.mock.calls.map(([, call]) => call.slot)).toEqual([1]);
    expect(h.onEvent.mock.calls.filter(([event]) => event.type === 'assign')).toHaveLength(2);
  });

  it('drops a failed voice lane and retries a fresh worker on a subsequent grant', async () => {
    const h = setup();
    h.tune();
    h.feed();
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledOnce());
    h.voices[0].crash();
    h.feed();
    await vi.waitFor(() => expect(h.connectDecoder).toHaveBeenCalledTimes(2));
    expect(h.onError).toHaveBeenCalledWith(new Error('voice failed'), 'lane-1');
    expect(h.disconnectDecoder).toHaveBeenCalledWith('lane-1');
    expect(h.connectDecoder.mock.calls[1][0]).toBe('lane-2');
  });

  it('does not stall a second lane while the first worker starts and stops a late completion', async () => {
    let resolveStartup!: () => void;
    const starting = new Promise<void>(resolve => { resolveStartup = resolve; });
    let hold = true;
    const h = setup(() => {
      const decoder = h.voice();
      h.voices.push(decoder);
      if (!hold) return decoder;
      hold = false;
      const start = decoder.start.getMockImplementation()!;
      decoder.start.mockImplementation(async options => { await starting; return start(options); });
      return decoder;
    });
    h.tune();
    h.feed();
    h.feed(grant({ freqHz: 850_200_000 }));
    await vi.waitFor(() => expect(h.connectDecoder.mock.calls.map(call => call[0])).toEqual(['lane-2']));
    const stopped = h.stop();
    resolveStartup();
    await stopped;
    expect(h.voices[0].stop).toHaveBeenCalledOnce();
    expect(h.connectDecoder).toHaveBeenCalledOnce();
  });
});
