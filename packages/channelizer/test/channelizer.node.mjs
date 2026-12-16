// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { createChannelizer, createRawTap, createReferenceChannelizer, createWasmChannelizer, geometry, ringReader, ringWriter } from '@dsdweb/channelizer';
import { checkFiltering, checkGeometryAndTones, checkModulation, checkResetAndJoin } from './checks.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL('../dist/channelizer.wasm', import.meta.url)));
const createWasm = () => createWasmChannelizer(wasm);
for (const [name, make] of [['reference', createReferenceChannelizer], ['WASM', createWasm]]) {
  test(`${name} frequency, phase, sample clock and block seams`, t => t.diagnostic(JSON.stringify(checkGeometryAndTones(make))));
  test(`${name} filter ripple and 25 kHz rejection`, t => t.diagnostic(JSON.stringify(checkFiltering(make))));
  test(`${name} carrier join, removal, gap and epoch reset`, () => checkResetAndJoin(make));
}
test('simultaneous 12.5 kHz-spaced C4FM-like carriers and WASM/reference agreement', t => {
  t.diagnostic(JSON.stringify(checkModulation(createReferenceChannelizer, createWasm)));
});

test('worker publishes lead-in, independent carrier rings and capture epochs', { timeout: 5_000 }, async () => {
  globalThis.Worker = class {
    constructor(url) {
      this.worker = new NodeWorker(`
        import { parentPort, workerData } from 'node:worker_threads';
        globalThis.self = { postMessage: message => parentPort.postMessage(message) };
        await import(workerData);
        parentPort.on('message', data => self.onmessage({ data }));
      `, { eval: true, workerData: url.href });
      this.worker.on('message', data => this.onmessage({ data }));
      this.worker.on('error', error => this.onerror(error));
    }
    postMessage(data) { this.worker.postMessage(data); }
    terminate() { void this.worker.terminate(); }
  };
  const input = createRawTap();
  const writer = ringWriter(input);
  let takeSpectrum;
  const spectrum = new Promise(resolve => { takeSpectrum = resolve; });
  const client = await createChannelizer({ input, wasm, onSpectrum: (bins, source) => takeSpectrum({ bins, source }) });
  try {
    const centerHz = 850_000_000;
    const source = { rateHz: 1_024_000, centerHz, epoch: 4 };
    const g = geometry(source.rateHz);
    const data = new Uint8Array(2 * 16_384).fill(133);
    async function read(reader) {
      await reader.wait();
      let result;
      reader.read((samples, info) => { result = { ...info, count: samples.length / 2 }; });
      assert.ok(result);
      return result;
    }
    function writeBlock(metadata) {
      assert.ok(writer.write(data, { ...metadata, samplePos: 0, gap: true }));
      assert.ok(writer.write(data.subarray(0, 2 * (g.points - 16_384)), { ...metadata, samplePos: 16_384, gap: false }));
    }
    await client.setSource(source);
    await client.setSpectrum(true);
    const a = ringReader(await client.addCarrier(centerHz, 19));
    writeBlock(source);
    const initial = await read(a);
    assert.deepEqual(initial, { rateHz: 48_000, centerHz, epoch: 4, generation: 19, gap: true, count: 960, samplePos: 120 });
    const b = ringReader(await client.addCarrier(centerHz + 12_500, 20));
    assert.deepEqual(await read(b), { ...initial, centerHz: centerHz + 12_500, generation: 20 });
    await client.removeCarrier(centerHz + 12_500);
    const { bins, source: spectrumSource } = await spectrum;
    assert.deepEqual(spectrumSource, source);
    assert.equal(bins.length, 1024);
    const peak = bins.indexOf(Math.max(...bins));
    assert.ok(Math.abs(peak - 512) <= 1, `DC expected in the middle, was in bin ${peak}`);
    assert.equal(b.closed, true);
    writeBlock({ ...source, centerHz: centerHz - 60_000, epoch: 5 });
    assert.deepEqual(await read(a), { ...initial, epoch: 5 });
    writer.close();
    assert.equal(await client.closed, undefined);
    assert.equal(a.closed, true);
  } finally {
    client.close();
    delete globalThis.Worker;
  }
});
