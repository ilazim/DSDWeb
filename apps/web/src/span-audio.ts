// SPDX-License-Identifier: GPL-3.0-or-later
import type { TaggedPcmBlock } from '@dsdweb/shared';
import type { CallView, PlaybackMode } from '@dsdweb/trunking';

const frameSamples = 160;
const frameMs = 20;
const jitterMs = 160;
const maxAheadFrames = 50;
type Input = Pick<TaggedPcmBlock, 'samplePos' | 'samples'>;
type Contribution = { call: CallView; samples: Int16Array; time: number };

/** Align voice decoders on the 8 kHz capture clock before selecting or mixing a 20 ms frame. */
export function createSpanAudio({ now = () => performance.now(), pick, output }: {
  now?: () => number;
  pick(calls: readonly CallView[], mode: PlaybackMode): readonly CallView[];
  output(samples: Int16Array, calls: readonly CallView[]): void;
}) {
  const frames = new Map<number, Map<string, Contribution>>();
  let firstFrame: number | undefined;
  let firstAt = 0;
  let nextFrame = 0;
  let latestFrame = 0;

  function reset() {
    frames.clear();
    firstFrame = undefined;
  }

  return {
    reset,
    remove(callId: string) {
      for (const group of frames.values()) group.delete(callId);
    },
    offer(block: Input, call: CallView) {
      if (block.samples.length !== frameSamples || !Number.isSafeInteger(block.samplePos) || block.samplePos < 0) return;
      const time = now();
      const frame = Math.round(block.samplePos / frameSamples);
      if (firstFrame === undefined || (!frames.size && frame > nextFrame + maxAheadFrames)) {
        firstFrame = nextFrame = frame;
        latestFrame = frame;
        firstAt = time + jitterMs;
      }
      if (frame < nextFrame || frame > nextFrame + maxAheadFrames) return;
      latestFrame = Math.max(latestFrame, frame);
      const group = frames.get(frame) ?? new Map<string, Contribution>();
      group.set(call.callId, { call, samples: block.samples, time });
      frames.set(frame, group);
    },
    tick(mode: PlaybackMode) {
      if (firstFrame === undefined) return;
      const time = now();
      const due = firstFrame + Math.floor((time - firstAt) / frameMs);
      // After a throttled tab resumes, drop expired audio and catch up without inserting a burst of old silence.
      if (due - nextFrame > maxAheadFrames) {
        reset();
        return;
      }
      for (; nextFrame <= due; nextFrame++) {
        const group = frames.get(nextFrame);
        frames.delete(nextFrame);
        if (!group?.size) {
          if (nextFrame <= latestFrame + 6) output(new Int16Array(frameSamples), []);
          continue;
        }
        const eligible = [...group.values()].filter(frame => time - frame.time <= 2 * jitterMs).map(({ call }) => call);
        const selected = pick(eligible, mode).map(call => ({ call, samples: group.get(call.callId)!.samples }));
        if (selected.length === 1) { output(selected[0].samples, [selected[0].call]); continue; }
        const mix = new Int16Array(frameSamples);
        if (selected.length) {
          for (let i = 0; i < mix.length; i++) {
            let sum = 0;
            for (const { samples } of selected) sum += samples[i];
            mix[i] = Math.round(sum / selected.length);
          }
        }
        output(mix, selected.map(({ call }) => call));
      }
    },
  };
}
