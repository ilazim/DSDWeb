// SPDX-License-Identifier: GPL-3.0-or-later
import type { AudioFormat } from '@dsdweb/shared';

export interface SampleInput {
  readonly format: AudioFormat;
  readonly samples: AsyncIterable<Int16Array>;
}

export { readPcm16Wav } from './wav';
