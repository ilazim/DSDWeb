// SPDX-License-Identifier: GPL-3.0-or-later
import type { AudioFormat } from '@dsdweb/shared';

export interface SampleInput {
  readonly format: AudioFormat;
  readonly samples: AsyncIterable<Int16Array>;
}

export { readPcm16Wav } from './wav';
export { detectInputCapabilities } from './capabilities';
export { openMicrophone, type MicrophoneInput } from './microphone';
export { RtlSdrInput } from './rtl-sdr';
export { BridgeInput, defaultBridgeUrl } from './bridge';
export type { RtlControlDiagnostic, RtlStatus } from './rtl-runtime';
export type { RtlSdrSettings } from '@dsdweb/shared';
