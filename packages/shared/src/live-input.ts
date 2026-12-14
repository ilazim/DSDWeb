// SPDX-License-Identifier: GPL-3.0-or-later
export interface InputRing {
  memory: SharedArrayBuffer;
  pointer: number;
}

export interface LiveAudioSource {
  kind: 'microphone';
  attach(ring: InputRing): Promise<void>;
  detach(): void;
}

export interface RtlSdrSettings {
  frequencyHz: number;
  gainDb: number | null;
  ppm: number;
  biasTee: boolean;
  sampleRate: number;
}

export interface RtlSdrSource {
  kind: 'rtl-sdr';
  settings: Readonly<RtlSdrSettings>;
  attach(ring: InputRing, command: (name: string, value: number) => Promise<void>): Promise<void>;
  detach(): void;
}
