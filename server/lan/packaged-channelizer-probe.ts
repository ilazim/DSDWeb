// SPDX-License-Identifier: GPL-3.0-or-later
import { createRawTap, ringReader, ringWriter } from '../../packages/channelizer/src/ring';
import type { Command, Response } from '../../packages/channelizer/src/worker-messages';

/** Exercise an already-built worker and its default kernel URL with one synthetic capture block. */
async function runPackagedChannelizer(path: string) {
  if (!crossOriginIsolated) throw new Error('The package did not serve an isolated browser page.');
  const worker = new Worker(path, { type: 'module' });
  const input = createRawTap();
  const writer = ringWriter(input);
  let next = 0;
  function send(command: Command) {
    const id = ++next;
    return new Promise<Extract<Response, { id: number }>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        worker.removeEventListener('message', receive);
        reject(new Error(`Packaged channelizer did not complete ${command.type}.`));
      }, 5000);
      function receive({ data }: MessageEvent<Response>) {
        if (!('id' in data) || data.id !== id) return;
        worker.removeEventListener('message', receive);
        clearTimeout(timeout);
        if ('error' in data) reject(new Error(data.error));
        else resolve(data);
      }
      worker.addEventListener('message', receive);
      worker.postMessage({ ...command, id });
    });
  }
  try {
    await send({ type: 'start', input });
    const source = { rateHz: 1_024_000, centerHz: 850_000_000, epoch: 4 };
    await send({ type: 'setSource', source });
    const reply = await send({ type: 'addCarrier', freqHz: source.centerHz, generation: 19 });
    if (!('ring' in reply) || !reply.ring) throw new Error('Packaged channelizer did not create a carrier ring.');
    const reader = ringReader(reply.ring);
    const block = new Uint8Array(25_600 * 2).fill(133);
    if (!writer.write(block.subarray(0, 32_768), { ...source, samplePos: 0, gap: true })
      || !writer.write(block.subarray(32_768), { ...source, samplePos: 16_384, gap: false })) {
      throw new Error('Synthetic samples did not enter the capture ring.');
    }
    for (let tries = 0; tries < 100; tries++) {
      let result;
      if (reader.read((samples, metadata) => {
        result = { ...metadata, count: samples.length / 2, peak: Math.max(...samples.map(Math.abs)) };
      })) return result;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('Packaged channelizer did not emit a synthetic carrier block.');
  } finally {
    writer.close();
    worker.terminate();
  }
}

Object.assign(window, { runPackagedChannelizer });
