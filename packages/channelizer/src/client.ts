// SPDX-License-Identifier: GPL-3.0-or-later
import { closeRing, type RingDescriptor } from '#ring';
import type { Source } from '#stream';
import type { Command, Request, Response } from '#worker-messages';
import type { ComplexRing } from '@dsdweb/shared/complex-ring';

export interface ChannelizerWorkerOptions {
  input: RingDescriptor<'cu8'>;
  /** The worker uses its bundled kernel URL by default. */
  wasm?: string | WebAssembly.Module;
  signal?: AbortSignal;
  onSpectrum?(bins: Float32Array, source: Source): void;
}

export type ChannelizerClient = Awaited<ReturnType<typeof createChannelizer>>;

export async function createChannelizer({ input, wasm, signal, onSpectrum }: ChannelizerWorkerOptions) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./channelizer.worker.ts', import.meta.url), { type: 'module' });
  const lanes = new Map<number, RingDescriptor<'cf32'>>();
  type Reply = Extract<Response, { id: number; error?: never }>;
  const pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let failure: Error | undefined;
  let source: Source | undefined;
  const sourceListeners = new Set<(source: Source) => void>();
  let finish!: (error?: Error) => void;
  const closed = new Promise<Error | undefined>(resolve => { finish = resolve; });
  const abort = () => stop();
  signal?.addEventListener('abort', abort, { once: true });

  function stop(error?: Error) {
    if (failure) return;
    failure = error ?? new Error('Channelizer is closed');
    signal?.removeEventListener('abort', abort);
    sourceListeners.clear();
    worker.terminate();
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
    for (const ring of lanes.values()) closeRing(ring);
    lanes.clear();
    finish(error);
  }

  worker.onmessage = ({ data }: MessageEvent<Response>) => {
    if ('type' in data) {
      if (data.type === 'source') {
        source = data.source;
        for (const listener of sourceListeners) listener(source);
      } else if (data.type === 'spectrum') onSpectrum?.(data.bins, data.source);
      else stop(data.error ? new Error(data.error) : undefined);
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
    get source(): Source | undefined { return source; },
    onSource(listener: (source: Source) => void) {
      sourceListeners.add(listener);
      return () => { sourceListeners.delete(listener); };
    },
    async setSource(source: Source) { await send({ type: 'setSource', source }); },
    async setSpectrum(enabled: boolean) { await send({ type: 'setSpectrum', enabled }); },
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
    /** Route 48 kHz CF32 into the decoder's own ring, with no main-thread sample copies. */
    async connectDecoder(lane: string, freqHz: number, epoch: number, generation: number, ring: ComplexRing) {
      await send({ type: 'connectDecoder', lane, freqHz, epoch, generation, ring });
    },
    async disconnectDecoder(lane: string) { await send({ type: 'disconnectDecoder', lane }); },
  };
}
