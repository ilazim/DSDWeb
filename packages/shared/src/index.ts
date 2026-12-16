// SPDX-License-Identifier: GPL-3.0-or-later
export interface AudioFormat {
  readonly sampleRateHz: number;
  readonly channels: number;
}

export type * from './engine-api';
export type * from './live-input';
export type * from './multi-decoder';
export * from './sync-rows';
export * from './dsd-csv';
export * from './span-planner';
export * from './radio-keys';
