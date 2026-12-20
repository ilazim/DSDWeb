// SPDX-License-Identifier: GPL-3.0-or-later

export const outputRate = 48000;
/** Every output frame is 20 ms, the Opus packet size. */
export const frameSamples = 960;
export const frameMs = 20;

/** One client's outgoing audio: a MediaStreamTrack fed with mono 48 kHz frames. */
export interface TrackSink {
  readonly track: MediaStreamTrack;
  /** Writes one frame of `frameSamples`; the timestamp is wall-clock milliseconds, so gaps between calls keep their length. Returns false when the frame was dropped because the sink is backed up. */
  write(frame: Float32Array, timestampMs: number): boolean;
  close(): void;
}

interface TrackGenerator extends MediaStreamTrack { writable: WritableStream<AudioData> }
type GeneratorConstructor = new (init: { kind: 'audio' }) => TrackGenerator;

/**
 * Chrome and Edge give a track you can write `AudioData` to (`MediaStreamTrackGenerator`). It needs no AudioContext, so
 * autoplay rules do not apply to a host that was not started from a gesture. Other engines fall back to an
 * AudioContext with a MediaStreamAudioDestinationNode, which must be resumed from a gesture.
 */
export function createTrackSink(): TrackSink {
  const Generator = (globalThis as { MediaStreamTrackGenerator?: GeneratorConstructor }).MediaStreamTrackGenerator;
  if (Generator && typeof AudioData !== 'undefined') return generatorSink(new Generator({ kind: 'audio' }));
  return contextSink();
}

function generatorSink(generator: TrackGenerator): TrackSink {
  const writer = generator.writable.getWriter();
  writer.closed.catch(() => undefined);
  return {
    track: generator,
    write(frame, timestampMs) {
      // Skip, rather than queue, when the encoder is behind: a queue would turn into extra delay.
      if ((writer.desiredSize ?? 1) <= 0) return false;
      const data = new AudioData({
        format: 'f32-planar', sampleRate: outputRate, numberOfFrames: frame.length, numberOfChannels: 1,
        timestamp: Math.round(timestampMs * 1000), data: frame as unknown as BufferSource,
      });
      writer.write(data).then(() => data.close(), () => data.close());
      return true;
    },
    close() { writer.close().catch(() => undefined); generator.stop(); },
  };
}

function contextSink(): TrackSink {
  const context = new AudioContext({ sampleRate: outputRate });
  const destination = context.createMediaStreamDestination();
  let next = 0;
  void context.resume().catch(() => undefined);
  return {
    track: destination.stream.getAudioTracks()[0]!,
    write(frame) {
      if (context.state !== 'running') return false;
      const buffer = context.createBuffer(1, frame.length, outputRate);
      buffer.copyToChannel(frame as Float32Array<ArrayBuffer>, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      // A small lead keeps scheduling ahead of the render thread; a stall resets it instead of piling up.
      next = Math.max(next, context.currentTime + 0.04);
      source.start(next);
      next += frame.length / outputRate;
      return true;
    },
    close() { void context.close().catch(() => undefined); },
  };
}
