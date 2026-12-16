// SPDX-License-Identifier: GPL-3.0-or-later
export { CallTracker, DelayLine, clampDelayMs, compileGate, type CallInfo, type Gate } from './gate';
export { ClientMix, type Frame, type MixOptions, type MixStats } from './mix';
export { Resampler } from './resample';
export { HostAudio, type AudioClient, type HostAudioOptions, type PcmFormat, type TaggedAudioSource } from './host-audio';
export { ClientAudio, type AudioSession, type AudioStats, type ClientAudioOptions, type Playing } from './client-audio';
export { createTrackSink, type TrackSink } from './sink';
export { withOpusParams, opusBitrate } from './rtc';

import type { HostAudio, PcmFormat } from './host-audio';

/** The engine calls the hook needs: `engine.subscribe` and the `onPcm` option of `engine.start`. */
export interface AudioEngine {
  subscribe(topics: ['call'], handler: (message: unknown) => void): () => void;
}

/**
 * The host UI's one call. Subscribes the mixer to the engine's unfiltered `call` topic and returns the `onPcm` for
 * `engine.start({ onPcm })`, plus a function that undoes the subscription.
 * Attach each `HostConnection` with `audio.attach(connection)` once it exists.
 */
export function bindEngineAudio(engine: AudioEngine, audio: HostAudio): {
  onPcm: (bytes: Uint8Array, format: PcmFormat) => void;
  unbind: () => void;
} {
  const unsubscribe = engine.subscribe(['call'], (message) => audio.pushCall(message));
  return { onPcm: audio.onPcm, unbind: unsubscribe };
}
