// SPDX-License-Identifier: GPL-3.0-or-later
export interface AudioFormat {
  readonly sampleRateHz: number;
  readonly channels: number;
}

export type * from './engine-api';
