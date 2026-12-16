// SPDX-License-Identifier: GPL-3.0-or-later
export interface InputRing {
  memory: SharedArrayBuffer;
  pointer: number;
  rigctlPointer?: number;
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
  autoPpm: boolean;
  /** Follow trunk grants that lie inside the captured span with the digital mixer, without retuning (`--rtl-inband`). */
  inband?: boolean;
  /** The span centre to open the tuner on with `inband` (`--rtl-span-center`); `frequencyHz` stays the start channel. */
  spanCenterHz?: number;
}

export interface RtlSdrSource {
  kind: 'rtl-sdr';
  settings: Readonly<RtlSdrSettings>;
  attach(ring: InputRing, command: (name: string, value: number) => Promise<void>): Promise<void>;
  detach(): void;
  /** Fatal input failure, including one that occurs after attach has resolved. */
  onError?(handler: (message: string) => void): () => void;
}

export type BridgeSourceOptions =
  | { mode: 'rtl-tcp'; settings: Readonly<RtlSdrSettings> }
  | { mode: 'pcm'; rigctl: boolean };

export interface BridgeSource {
  kind: 'bridge';
  options: BridgeSourceOptions;
  attach(ring: InputRing, command: (name: string, value: number) => Promise<void>): Promise<void>;
  detach(): void;
}
