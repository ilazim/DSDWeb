// SPDX-License-Identifier: GPL-3.0-or-later
import { carrierPlan, geometry, guard, outputRate, resampler, type CarrierPlan, type Geometry } from '#dsp';

export interface Source {
  /** Applied complex sample rate and physical tuner centre; input CU8 is unrotated. */
  rateHz: number;
  centerHz: number;
  epoch: number;
}

export interface InputBlock {
  data: Uint8Array;
  samplePos: number;
  gap?: boolean;
}

export interface OutputBlock {
  /** View of reusable storage, valid until the consumer callback returns. */
  data: Float32Array;
  samplePos: number;
  epoch: number;
  gap: boolean;
  generation: number;
}

export interface Kernel {
  load(data: Uint8Array): void;
  forward(): void;
  extract(carrier: CarrierPlan, blockPos: number): Float32Array;
  spectrum?(bins: Float32Array): void;
  close(): void;
}

export type KernelFactory = (g: Geometry) => Kernel;
type Sink = (block: OutputBlock) => void;
interface Carrier { freqHz: number; sink: Sink; plan?: CarrierPlan; gap: boolean; generation: number }

export class Channelizer {
  #source?: Source;
  #kernel?: Kernel;
  #geometry?: Geometry;
  #convert?: ReturnType<typeof resampler>;
  #input = new Uint8Array(0);
  #output = new Float32Array(0);
  #filled = 0;
  #blockLength = 0;
  #blockPos = 0;
  #nextPos?: number;
  #spectrum = false;
  #carriers = new Map<number | string, Carrier>();
  #closed = false;
  readonly #createKernel: KernelFactory;

  constructor(createKernel: KernelFactory) { this.#createKernel = createKernel; }

  setSource(source: Source) {
    if (this.#closed) throw new Error('Channelizer closed');
    if (!Number.isFinite(source.centerHz) || !Number.isSafeInteger(source.epoch) || source.epoch < 0) {
      throw new RangeError('Invalid channelizer source');
    }
    const old = this.#source;
    if (old && old.epoch === source.epoch) {
      if (old.rateHz !== source.rateHz || old.centerHz !== source.centerHz) throw new Error('Source change requires a new epoch');
      return;
    }
    if (old && source.epoch < old.epoch) throw new Error('Stale channelizer source');
    const g = geometry(source.rateHz);
    if (this.#geometry?.rateHz !== g.rateHz) {
      const kernel = this.#createKernel(g);
      this.#kernel?.close();
      this.#kernel = kernel;
      this.#geometry = g;
      this.#convert = resampler(g);
      this.#input = new Uint8Array(2 * g.points);
      this.#output = new Float32Array(2 * (Math.ceil(g.hop * outputRate / g.rateHz) + 1));
    }
    this.#source = { ...source };
    for (const carrier of this.#carriers.values()) {
      const offset = carrier.freqHz - source.centerHz;
      carrier.plan = Math.abs(offset) + 12_500 <= source.rateHz / 2 ? carrierPlan(g, offset) : undefined;
    }
    this.#reset();
  }

  addCarrier(freqHz: number, sink: Sink, generation = 0, key: number | string = freqHz) {
    if (this.#closed) throw new Error('Channelizer closed');
    if (!Number.isFinite(freqHz) || !Number.isSafeInteger(generation) || generation < 0) throw new RangeError('Invalid carrier');
    if (this.#carriers.has(key)) throw new Error('Carrier already assigned');
    const plan = this.#source && carrierPlan(this.#geometry!, freqHz - this.#source.centerHz);
    const carrier = { freqHz, plan, sink, gap: true, generation };
    this.#carriers.set(key, carrier);
    if (this.#spectrum) this.#emit(carrier);
  }

  removeCarrier(key: number | string) { this.#carriers.delete(key); }

  readSpectrum(bins: Float32Array) {
    if (!this.#spectrum || !this.#kernel?.spectrum) return false;
    this.#kernel.spectrum(bins);
    return true;
  }

  push({ data, samplePos, gap }: InputBlock) {
    if (!this.#kernel || !this.#geometry) throw new Error('Set the channelizer source before pushing data');
    if (data.length % 2 || !Number.isSafeInteger(samplePos + data.length / 2) || !Number.isSafeInteger(samplePos) || samplePos < 0) {
      throw new RangeError('Invalid CU8 input block');
    }
    if (gap || samplePos !== this.#nextPos) {
      this.#reset();
      this.#blockPos = samplePos;
    }
    this.#nextPos = samplePos + data.length / 2;
    for (let i = 0; i < data.length;) {
      const take = Math.min(this.#blockLength - this.#filled, data.length - i);
      this.#input.set(data.subarray(i, i + take), this.#filled);
      i += take;
      this.#filled += take;
      if (this.#filled !== this.#blockLength) continue;
      this.#kernel.load(this.#input.subarray(0, this.#filled));
      this.#kernel.forward();
      if (this.#spectrum) this.#blockPos += this.#geometry.hop;
      this.#spectrum = true;
      this.#filled = 0;
      this.#blockLength = 2 * this.#geometry.hop;
      for (const carrier of this.#carriers.values()) this.#emit(carrier);
    }
  }

  close() {
    this.#kernel?.close();
    this.#kernel = undefined;
    this.#carriers.clear();
    this.#closed = true;
  }

  #reset() {
    this.#filled = 0;
    this.#blockLength = 2 * this.#geometry!.points;
    this.#nextPos = undefined;
    this.#spectrum = false;
    for (const carrier of this.#carriers.values()) carrier.gap = true;
  }

  #emit(carrier: Carrier) {
    if (!carrier.plan) return;
    const input = this.#kernel!.extract(carrier.plan, this.#blockPos);
    const { samplePos, count } = this.#convert!(input, this.#blockPos, this.#output);
    const gap = carrier.gap;
    carrier.gap = false;
    carrier.sink({ data: this.#output.subarray(0, count * 2), samplePos, gap, epoch: this.#source!.epoch, generation: carrier.generation });
  }
}
