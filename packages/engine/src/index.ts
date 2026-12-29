// SPDX-License-Identifier: GPL-3.0-or-later
import { voiceModes, type VoiceMode } from './voice-modes';

export { voiceModes, type VoiceMode } from './voice-modes';
export { createEngine } from './client';
export { createPcmPlayback } from './audio';
export type { EngineClient, EngineClientOptions, EngineExit, StartOptions, EngineInput } from './client';
export type { EngineAudio, EngineAudioGap, EngineAudioStats } from './audio';
export type { RadioKey } from '@dsdweb/shared';
export type { TaggedPcmBlock, TypedGrant, VoiceCallEvent } from '@dsdweb/shared';
export { openComplexRing, type ComplexBlock, type ComplexRing } from './complex-ring';
export type { DecodePolicy } from './policy-args';
export { createVisualReader, createVisualTap, type VisualReader, type VisualFrame } from './visuals';

export function wavDecodeArgs(mode: VoiceMode, input: string): string[] {
  return ['--frontend', 'none', voiceModes[mode].flag, '-o', '-', '-i', input];
}

export interface EngineOptions {
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  stdout?: (byte: number) => void;
  onExit?: (code: number) => void;
  onAbort?: (reason: unknown) => void;
  noExitRuntime?: boolean;
  locateFile?: (path: string, prefix: string) => string;
  apiRead?: (target: Uint8Array) => number;
  apiWrite?: (source: Uint8Array) => void;
  apiReady?: () => boolean;
  voiceGeneration?: () => number;
  voiceOutput?: (slot: number, epoch: number, generation: number, tg: number, src: number, enc: number,
    reason: number, samplePos: number, samples?: Int16Array, decryptable?: number, algid?: number, kid?: number) => void;
  visualWrite?: (spectrum: Float32Array, rate: number, constellation: Float32Array, eye: Float32Array, sps: number) => void;
}

export interface Engine {
  callMain(args: string[]): void;
  HEAPU8: Uint8Array;
  _dsd_web_pcm_ring(): number;
  _dsd_rtl_web_ring(): number;
  _dsd_web_rigctl_ring(): number;
  _dsd_web_complex_ring(): number;
  _dsd_web_voice_output_enable(): void;
  _dsdweb_capture_visuals?: () => void;
  FS: {
    mkdir(path: string): void;
    chdir(path: string): void;
    writeFile(path: string, data: Uint8Array): void;
  };
}

// Load the generated ES module from its deployed URL, alongside its wasm file.
export async function loadEngine(url: string | URL, options: EngineOptions = {}): Promise<Engine> {
  const { default: createDsdNeo }: { default: (options: EngineOptions) => Promise<Engine> } =
    await import(/* @vite-ignore */ String(url));
  return createDsdNeo(options);
}
