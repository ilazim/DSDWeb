// SPDX-License-Identifier: GPL-3.0-or-later
import type { RingDescriptor } from '#ring';
import type { Source } from '#stream';
import type { ComplexRing } from '@dsdweb/shared/complex-ring';

export type Command =
  | { type: 'start'; input: RingDescriptor<'cu8'>; wasm?: WebAssembly.Module | string }
  | { type: 'setSource'; source: Source }
  | { type: 'setSpectrum'; enabled: boolean }
  | { type: 'addCarrier'; freqHz: number; generation: number }
  | { type: 'removeCarrier'; freqHz: number }
  | { type: 'connectDecoder'; lane: string; freqHz: number; epoch: number; generation: number; ring: ComplexRing }
  | { type: 'disconnectDecoder'; lane: string };

export type Request = Command & { id: number };
export type Response =
  | { id: number; ring?: RingDescriptor<'cf32'> }
  | { id: number; error: string }
  | { type: 'source'; source: Source }
  | { type: 'spectrum'; source: Source; bins: Float32Array<ArrayBuffer> }
  | { type: 'closed'; error?: string };
