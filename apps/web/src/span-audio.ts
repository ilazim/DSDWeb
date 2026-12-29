// SPDX-License-Identifier: GPL-3.0-or-later
import type { TaggedPcmBlock } from '@dsdweb/shared';
import type { CallView, PlaybackMode } from '@dsdweb/trunking';

const frameSamples = 160;
const frameMs = 20;
const jitterMs = 160;
const maxAheadFrames = 50;
const tailFrames = 6;
type Input = Pick<TaggedPcmBlock, 'samplePos' | 'samples'>;
type Contribution<Call> = { call: Call; samples: Int16Array; time: number };

/** Align voice decoders on the 8 kHz capture clock before selecting or mixing a 20 ms frame. */
export function createSpanAudio<Call extends { callId: string } = CallView>({ now = () => performance.now(), pick, output }: {
  now?: () => number;
  pick(calls: readonly Call[], mode: PlaybackMode): readonly Call[];
  output(samples: Int16Array, calls: readonly Call[], missingPcm?: boolean): void;
}) {
  const frames = new Map<number, Map<string, Contribution<Call>>>();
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
    offer(block: Input, call: Call) {
      if (block.samples.length !== frameSamples || !Number.isSafeInteger(block.samplePos) || block.samplePos < 0) return;
      const time = now();
      const frame = Math.round(block.samplePos / frameSamples);
      // An idle gap can move the wall-clock playout cursor past a newly warmed lane's
      // first PCM. Re-anchor once there is no audio left to align on the old timeline.
      if (firstFrame === undefined || (!frames.size && (frame > nextFrame + maxAheadFrames || nextFrame > latestFrame + tailFrames))) {
        firstFrame = nextFrame = latestFrame = frame;
        firstAt = time + jitterMs;
      }
      if (frame < nextFrame || frame > nextFrame + maxAheadFrames) return;
      latestFrame = Math.max(latestFrame, frame);
      const group = frames.get(frame) ?? new Map<string, Contribution<Call>>();
      group.set(call.callId, { call, samples: block.samples, time });
      frames.set(frame, group);
    },
    tick(mode: PlaybackMode, voiceActive = false) {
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
          if (nextFrame <= latestFrame + tailFrames) output(new Int16Array(frameSamples), [], voiceActive);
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
