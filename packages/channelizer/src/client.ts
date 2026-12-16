// SPDX-License-Identifier: GPL-3.0-or-later
import { closeRing, type RingDescriptor } from '#ring';
import type { Source } from '#stream';
import type { Command, Request, Response } from '#worker-messages';

export interface ChannelizerWorkerOptions {
  input: RingDescriptor<'cu8'>;
  /** The worker uses its bundled kernel URL by default. */
  wasm?: string | WebAssembly.Module;
}

export async function createChannelizer({ input, wasm }: ChannelizerWorkerOptions) {
  const worker = new Worker(new URL('./channelizer.worker.ts', import.meta.url), { type: 'module' });
  const lanes = new Map<number, RingDescriptor<'cf32'>>();
  type Reply = Extract<Response, { id: number; error?: never }>;
  const pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let failure: Error | undefined;
  let finish!: (error?: Error) => void;
  const closed = new Promise<Error | undefined>(resolve => { finish = resolve; });

  function stop(error?: Error) {
    if (failure) return;
    failure = error ?? new Error('Channelizer is closed');
    worker.terminate();
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
    for (const ring of lanes.values()) closeRing(ring);
    lanes.clear();
    finish(error);
  }

  worker.onmessage = ({ data }: MessageEvent<Response>) => {
    if ('type' in data) {
      stop(data.error ? new Error(data.error) : undefined);
      return;
    }
    const request = pending.get(data.id);
    pending.delete(data.id);
    if ('error' in data) request?.reject(new Error(data.error));
    else request?.resolve(data);
  };
  worker.onerror = event => stop(new Error(event.message || 'Channelizer worker failed'));
  worker.onmessageerror = () => stop(new Error('Channelizer worker message could not be decoded'));

  function send(command: Command) {
    if (failure) return Promise.reject(failure);
    return new Promise<Reply>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      try { worker.postMessage({ ...command, id } satisfies Request); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }

  try { await send({ type: 'start', input, wasm }); }
  catch (error) { stop(); throw error; }
  return {
    closed,
    close() { stop(); },
    async setSource(source: Source) { await send({ type: 'setSource', source }); },
    async addCarrier(freqHz: number, generation = 0) {
      const { ring } = await send({ type: 'addCarrier', freqHz, generation });
      if (!ring) throw new Error('Channelizer worker returned no carrier ring');
      lanes.set(freqHz, ring);
      return ring;
    },
    async removeCarrier(freqHz: number) {
      await send({ type: 'removeCarrier', freqHz });
      lanes.delete(freqHz);
    },
  };
}
