// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { createEngine } from './index';
import type { EngineTransport, StartOptions } from './client';
import type { FromWorker, ToWorker } from './worker-messages';

const welcome = { type: 'welcome', protocol: 1, auth_required: false, topics: ['call', 'status'], commands: 184, max_line: 262144 };
const options: StartOptions = { input: { kind: 'wav', data: new Uint8Array() }, mode: 'p25-phase1' };

class MockWorker implements EngineTransport {
  onmessage: EngineTransport['onmessage'] = null;
  onerror: EngineTransport['onerror'] = null;
  onmessageerror: EngineTransport['onmessageerror'] = null;
  sent: ToWorker[] = [];
  terminated = false;

  get requests() {
    return this.sent.flatMap((message) => message.type === 'ndjson' ? [JSON.parse(message.text)] : []);
  }

  postMessage(message: ToWorker) {
    this.sent.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  emit(data: FromWorker) {
    this.onmessage?.({ data } as MessageEvent<FromWorker>);
  }

  lines(...messages: unknown[]) {
    this.emit({ type: 'ndjson', text: messages.map((message) => `${JSON.stringify(message)}\n`).join('') });
  }
}

function setup() {
  const workers: MockWorker[] = [];
  const engine = createEngine({ moduleUrl: 'https://example.test/dsd-neo.mjs', workerFactory: () => {
    const worker = new MockWorker();
    workers.push(worker);
    return worker;
  } });
  return { engine, workers };
}

describe('Engine client', () => {
  it('sends keys only in the selected session’s worker startup message', async () => {
    const { engine, workers } = setup();
    const keys = [{ kind: 'rc4-des', value: '123456789a' }] as const;
    const started = engine.start({ ...options, keys });
    expect(workers[0].sent).toEqual([expect.objectContaining({ type: 'start', keys })]);
    workers[0].lines(welcome);
    await started;
    workers[0].emit({ type: 'exit', code: 0 });
    const restarted = engine.start(options);
    expect(workers[1].sent[0]).not.toHaveProperty('keys');
    workers[1].lines(welcome);
    await restarted;
    workers[1].emit({ type: 'exit', code: 0 });
  });

  it('turns the encrypted-audio mute off once, before decoding, only when asked', async () => {
    const { engine, workers } = setup();
    const started = engine.start({ ...options, policy: { muteEncrypted: false } });
    expect(workers[0].sent[0]).toEqual(expect.objectContaining({ type: 'start', policy: { muteEncrypted: false } }));
    workers[0].lines(welcome);
    await vi.waitFor(() => expect(workers[0].requests.map((request) => request.cmd)).toContain('all_mutes_toggle'));
    const request = workers[0].requests.find((item) => item.cmd === 'all_mutes_toggle');
    workers[0].lines({ id: request.id, ok: true, status: 'queued' });
    await started;
    expect(workers[0].sent.some((message) => message.type === 'decode')).toBe(true);
    workers[0].emit({ type: 'exit', code: 0 });
    const muted = engine.start({ ...options, policy: { muteEncrypted: true } });
    workers[1].lines(welcome);
    await muted;
    expect(workers[1].requests.map((item) => item.cmd)).not.toContain('all_mutes_toggle');
    workers[1].emit({ type: 'exit', code: 0 });
  });

  it('passes the initial visuals state and forwards later changes to the running worker', async () => {
    const { engine, workers } = setup();
    engine.setVisuals(true);
    const started = engine.start({ ...options, visuals: false });
    expect(workers[0].sent[0]).toEqual(expect.objectContaining({ type: 'start', visuals: false }));
    workers[0].lines(welcome);
    await started;
    engine.setVisuals(true);
    expect(workers[0].sent.at(-1)).toEqual({ type: 'visuals', enabled: true });
    engine.setVisuals(false);
    expect(workers[0].sent.at(-1)).toEqual({ type: 'visuals', enabled: false });
    workers[0].emit({ type: 'exit', code: 0 });
    const count = workers[0].sent.length;
    engine.setVisuals(true);
    expect(workers[0].sent).toHaveLength(count);
  });

  it('frames split and batched NDJSON and correlates interleaved replies by ID', async () => {
    const { engine, workers } = setup();
    const received: unknown[] = [];
    engine.subscribe(['call'], (call) => received.push(call));
    const started = engine.start(options);
    const [worker] = workers;
    const handshake = JSON.stringify(welcome);
    worker.emit({ type: 'ndjson', text: `\n${handshake.slice(0, 30)}` });
    expect(worker.requests).toEqual([]);
    worker.emit({ type: 'ndjson', text: `${handshake.slice(30)}\r\n` });
    expect(worker.requests).toEqual([{ id: 1, cmd: 'subscribe', params: { topics: ['call'] } }]);
    worker.lines({ id: 1, ok: true, topics: ['call'] });
    await expect(started).resolves.toEqual(welcome);
    expect(worker.sent.at(-1)).toEqual({ type: 'decode' });

    const first = engine.command('list_commands');
    const second = engine.command('get', { what: 'call' });
    const call = { type: 'call', seq: 7, slots: [] };
    const failure = { id: 2, ok: false, error: { code: 'internal_error', message: 'test' } };
    const success = { id: 3, ok: true, what: 'call', data: call };
    worker.lines({ id: 99, ok: true }, success, call, failure);
    await expect(first).resolves.toEqual(failure);
    await expect(second).resolves.toEqual(success);
    expect(received).toEqual([call]);
    worker.emit({ type: 'exit', code: 0 });
    expect(worker.terminated).toBe(true);
  });

  it('rejects pending commands on exit and ignores old worker messages after restart', async () => {
    const { engine, workers } = setup();
    const start = engine.start(options);
    workers[0].lines(welcome);
    await start;
    const command = engine.command('ping');
    workers[0].emit({ type: 'exit', code: 0 });
    await expect(command).rejects.toThrow('Engine exited (0)');

    const restarted = engine.start(options);
    workers[0].emit({ type: 'error', message: 'stale' });
    workers[1].lines(welcome);
    await restarted;
    const stop = engine.stop();
    expect(workers[1].requests).toEqual([{ id: 1, cmd: 'quit' }]);
    workers[1].emit({ type: 'exit', code: 0 });
    await stop;
    expect(workers.every((worker) => worker.terminated)).toBe(true);
  });

  it('handles cancellation during startup and rejects malformed NDJSON', async () => {
    const { engine, workers } = setup();
    const start = engine.start(options);
    await engine.stop();
    await expect(start).rejects.toThrow('Engine stopped');
    expect(workers[0].terminated).toBe(true);

    const restarted = engine.start(options);
    workers[1].emit({ type: 'ndjson', text: '{bad JSON}\n' });
    await expect(restarted).rejects.toThrow(SyntaxError.prototype.name);
    expect(workers[1].terminated).toBe(true);
  });

  it('ends the engine promptly on a fatal RTL-SDR fault after input attach', async () => {
    const { engine, workers } = setup();
    const exit = vi.fn();
    engine.onExit(exit);
    const unlisten = vi.fn();
    const onError = vi.fn((_handler: (error: string) => void) => unlisten);
    const detach = vi.fn();
    const started = engine.start({ ...options, input: { kind: 'rtl-sdr',
      settings: { frequencyHz: 390_450_000, gainDb: null, ppm: 0, autoPpm: false, biasTee: false, sampleRate: 1_024_000 },
      attach: async () => {}, detach, onError,
    } });
    const [worker] = workers;
    worker.emit({ type: 'input-ring', memory: new SharedArrayBuffer(40), pointer: 0 });
    worker.lines(welcome);
    await started;
    onError.mock.calls[0][0]('USB sample transfer failed');
    expect(worker.terminated).toBe(true);
    expect(detach).toHaveBeenCalledOnce();
    expect(unlisten).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith({ code: null, stopped: false, error: 'USB sample transfer failed' });
  });

  it('keeps overlapping subscriptions and unsubscribes the last listener', async () => {
    const { engine, workers } = setup();
    const first = engine.subscribe(['call'], () => {});
    const second = engine.subscribe(['call'], () => {});
    const started = engine.start(options);
    workers[0].lines(welcome);
    workers[0].lines({ id: 1, ok: true, topics: ['call'] });
    await started;
    first();
    expect(workers[0].requests).toHaveLength(1);
    second();
    expect(workers[0].requests.at(-1)).toEqual({ id: 2, cmd: 'unsubscribe', params: { topics: ['call'] } });
    workers[0].lines({ id: 2, ok: true, topics: [] });
    workers[0].emit({ type: 'exit', code: 0 });
  });
});
