// SPDX-License-Identifier: GPL-3.0-or-later
import { outputRate } from '#dsp';
import { createRing, ringReader, ringWriter } from '#ring';
import type { Channelizer, Source } from '#stream';
import { createWasmChannelizer } from '#wasm';
import type { Request, Response } from '#worker-messages';
import { decoderSink } from '#decoder-sink';

const worker = self as unknown as {
  postMessage(message: Response, transfer?: Transferable[]): void;
  onmessage(event: MessageEvent<Request>): void;
};
const lanes = new Map<number, ReturnType<typeof ringWriter<'cf32'>>>();
let channelizer: Channelizer | undefined;
let source: Source | undefined;
let spectrumEnabled = false;
let nextSpectrum = 0;

function setSource(next: Source) {
  channelizer!.setSource(next);
  if (next.epoch !== source?.epoch) worker.postMessage({ type: 'source', source: next });
  source = next;
}

function close(error?: string) {
  channelizer?.close();
  channelizer = undefined;
  for (const lane of lanes.values()) lane.close();
  lanes.clear();
  worker.postMessage({ type: 'closed', error });
}

async function pump(reader: ReturnType<typeof ringReader<'cu8'>>) {
  try {
    for (;;) {
      let read = 0;
      while (read < 8 && reader.read((data, info) => {
        if (source && info.epoch < source.epoch) return;
        if (!source || info.epoch !== source.epoch || info.rateHz !== source.rateHz || info.centerHz !== source.centerHz) {
          setSource({ rateHz: info.rateHz, centerHz: info.centerHz, epoch: info.epoch });
        }
        channelizer!.push({ data, samplePos: info.samplePos, gap: info.gap });
      })) read++;
      if (read && spectrumEnabled && source && performance.now() >= nextSpectrum) {
        const bins = new Float32Array(1024);
        if (channelizer!.readSpectrum(bins)) {
          worker.postMessage({ type: 'spectrum', bins, source }, [bins.buffer]);
          nextSpectrum = performance.now() + 50;
        }
      }
      if (read === 8) {
        // Yield to carrier updates even if the USB writer keeps the input queue full.
        await new Promise(resolve => setTimeout(resolve, 0));
      } else if (reader.closed) {
        close();
        return;
      } else await reader.wait();
    }
  } catch (error) {
    close(String(error));
  }
}

worker.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      let wasm = data.wasm;
      if (!(wasm instanceof WebAssembly.Module)) {
        const response = await fetch(wasm ?? new URL('../dist/channelizer.wasm', import.meta.url));
        if (!response.ok) throw new Error(`Channelizer WASM fetch failed (${response.status})`);
        wasm = await WebAssembly.compile(await response.arrayBuffer());
      }
      channelizer = createWasmChannelizer(wasm);
      const reader = ringReader(data.input);
      worker.postMessage({ id: data.id });
      void pump(reader);
      return;
    }
    if (!channelizer) throw new Error('Channelizer is closed');
    switch (data.type) {
      case 'setSource':
        setSource(data.source);
        break;
      case 'setSpectrum':
        spectrumEnabled = data.enabled;
        break;
      case 'addCarrier': {
        const ring = createRing('cf32', 32, 1_024);
        const lane = ringWriter(ring);
        channelizer.addCarrier(data.freqHz, block => lane.write(block.data, {
          ...block, rateHz: outputRate, centerHz: data.freqHz,
        }), data.generation);
        lanes.set(data.freqHz, lane);
        worker.postMessage({ id: data.id, ring });
        return;
      }
      case 'removeCarrier':
        channelizer.removeCarrier(data.freqHz);
        lanes.get(data.freqHz)?.close();
        lanes.delete(data.freqHz);
        break;
      case 'connectDecoder':
        if (source?.epoch !== data.epoch) throw new Error('Stale decoder capture epoch');
        channelizer.addCarrier(data.freqHz, decoderSink(data.ring, data.epoch, data.generation), data.generation, data.lane);
        break;
      case 'disconnectDecoder':
        channelizer.removeCarrier(data.lane);
        break;
    }
    worker.postMessage({ id: data.id });
  } catch (error) {
    worker.postMessage({ id: data.id, error: String(error) });
  }
};
