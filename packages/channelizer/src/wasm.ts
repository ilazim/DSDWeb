// SPDX-License-Identifier: GPL-3.0-or-later
import { guard, rotation } from '#dsp';
import { Channelizer } from '#stream';

interface KernelExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  ch_abi(): number;
  ch_plan_create(points: number, inversePoints: number): number;
  ch_plan_destroy(plan: number): void;
  ch_plan_input_cu8(plan: number): number;
  ch_plan_load_cu8(plan: number, count: number): void;
  ch_plan_forward(plan: number): void;
  ch_plan_mask(plan: number): number;
  ch_plan_extract(plan: number, bin: number, startCycles: number, stepCycles: number): void;
  ch_plan_output(plan: number): number;
  ch_plan_spectrum(plan: number): number;
}

export function createWasmChannelizer(wasm: WebAssembly.Module | BufferSource) {
  const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
  const { exports } = new WebAssembly.Instance(module);
  const api = exports as KernelExports;
  if (api.ch_abi?.() !== 2) throw new Error('Unsupported channelizer WASM ABI');
  api._initialize();
  return new Channelizer(g => {
    const plan = api.ch_plan_create(g.points, g.inversePoints);
    if (!plan) throw new Error('Could not allocate channelizer FFT plan');
    const input = new Uint8Array(api.memory.buffer, api.ch_plan_input_cu8(plan), 2 * g.points);
    const mask = new Float32Array(api.memory.buffer, api.ch_plan_mask(plan), g.inversePoints);
    const output = new Float32Array(api.memory.buffer, api.ch_plan_output(plan), 2 * (g.inversePoints * 4 / 5 + 2 * guard));
    const spectrum = new Float32Array(api.memory.buffer, api.ch_plan_spectrum(plan), 2 * g.points);
    return {
      load(data) { input.set(data); api.ch_plan_load_cu8(plan, data.length / 2); },
      forward() { api.ch_plan_forward(plan); },
      extract(carrier, blockPos) {
        mask.set(carrier.mask);
        api.ch_plan_extract(plan, carrier.bin, ...rotation(g, carrier, blockPos));
        return output;
      },
      spectrum(bins) {
        const n = g.points;
        const middle = Math.ceil(n / 2);
        for (let i = 0; i < bins.length; i++) {
          let peak = 0;
          const end = Math.floor((i + 1) * n / bins.length);
          for (let j = Math.floor(i * n / bins.length); j < end; j++) {
            const idx = 2 * ((j + middle) % n);
            peak = Math.max(peak, spectrum[idx] ** 2 + spectrum[idx + 1] ** 2);
          }
          bins[i] = 10 * Math.log10(Math.max(1e-12, peak / (n * n)));
        }
      },
      close() { api.ch_plan_destroy(plan); },
    };
  });
}
