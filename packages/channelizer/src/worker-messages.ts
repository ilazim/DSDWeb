// SPDX-License-Identifier: GPL-3.0-or-later
import type { RingDescriptor } from '#ring';
import type { Source } from '#stream';

export type Command =
  | { type: 'start'; input: RingDescriptor<'cu8'>; wasm?: WebAssembly.Module | string }
  | { type: 'setSource'; source: Source }
  | { type: 'addCarrier'; freqHz: number; generation: number }
  | { type: 'removeCarrier'; freqHz: number };

export type Request = Command & { id: number };
export type Response =
  | { id: number; ring?: RingDescriptor<'cf32'> }
  | { id: number; error: string }
  | { type: 'closed'; error?: string };
