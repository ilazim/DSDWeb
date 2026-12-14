// SPDX-License-Identifier: GPL-3.0-or-later
export type VoiceMode = 'p25-phase1' | 'dmr';
export { createEngine } from './client';
export type { EngineClient, EngineClientOptions, EngineExit, StartOptions, EngineInput } from './client';
export type { EngineAudio, EngineAudioStats } from './audio';

const modeFlags: Record<VoiceMode, string> = { 'p25-phase1': '-f1', dmr: '-fs' };

export function wavDecodeArgs(mode: VoiceMode, input: string): string[] {
  return ['--frontend', 'none', modeFlags[mode], '-o', '-', '-i', input];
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
}

export interface Engine {
  callMain(args: string[]): void;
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
