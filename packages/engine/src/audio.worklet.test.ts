// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { EngineAudioGap } from './audio';
import { beginPcmVoiceTracking, createPcmRing, pcmHeader, pcmRate, setPcmVoice, writePcm } from './pcm-ring';

const outputRate = 48000;
const block = 128;

function loadPlayer(initiallyTracked = false, prebufferSeconds = 0.9) {
  let Player: any;
  const gaps: EngineAudioGap[] = [];
  const source = readFileSync(new URL('./audio.worklet.js', import.meta.url), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(
    class { port = { postMessage: ({ gap }: { gap: EngineAudioGap }) => gaps.push(gap) }; },
    (_name: string, cls: unknown) => { Player = cls; },
    outputRate,
  );
  const player = new Player();
  const ring = createPcmRing(1, initiallyTracked);
  player.port.onmessage({ data: { ring, sourceRate: pcmRate, prebuffer: pcmRate * prebufferSeconds } });
  const render = (seconds: number) => {
    for (let i = 0; i < Math.ceil((seconds * outputRate) / block); i++) {
      player.process([], [[new Float32Array(block), new Float32Array(block)]]);
    }
  };
  const speak = (seconds: number) => writePcm(ring, new Uint8Array(seconds * pcmRate * 2).fill(1));
  const underruns = () => Atomics.load(ring.header, pcmHeader.underrun);
  const estimatedUnderruns = () => Atomics.load(ring.header, pcmHeader.estimatedUnderrun);
  const trackVoice = () => beginPcmVoiceTracking(ring);
  const voice = (active: boolean) => setPcmVoice(ring, active);
  const played = () => Atomics.load(ring.header, pcmHeader.played);
  return { render, speak, underruns, estimatedUnderruns, trackVoice, played, voice, gaps };
}

test('idle gaps between bursts are not underruns', () => {
  const p = loadPlayer();
  for (let call = 0; call < 3; call++) {
    p.speak(2);
    p.render(2.5);
    p.render(20); // idle time between calls
  }
  expect(p.underruns()).toBe(0);
  expect(p.estimatedUnderruns()).toBe(0);
});

test('PCM starving in the middle of a stream is an underrun', () => {
  const p = loadPlayer();
  p.speak(2);
  p.render(2.5); // plays out, then starves briefly
  p.speak(2); // PCM resumes within the same stream
  p.render(3);
  expect(p.underruns()).toBeGreaterThan(0);
  expect(p.underruns()).toBeLessThan(outputRate);
});

test.each([0.9, 0.12])('a short inter-call pause is not starvation (prebuffer %ss)', prebuffer => {
  const p = loadPlayer(true, prebuffer);
  p.voice(true);
  p.speak(1);
  p.render(0.5);
  p.voice(false);
  p.render(0.8);
  p.voice(true);
  p.speak(0.06);
  p.render(0.1);
  expect(p.played()).toBe(outputRate);
  p.voice(false);
  p.render(0.1);
  expect(p.played()).toBe(outputRate * 1.06);
  expect(p.underruns()).toBe(0);
  expect(p.gaps).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'idle', bufferedFrames: 0, lastPcmAtMs: expect.any(Number), voiceChangedAtMs: expect.any(Number) }),
    expect.objectContaining({ kind: 'voice-startup', bufferedFrames: pcmRate * 0.06 }),
  ]));
});

test('counts active starvation immediately, even if the call ends without more PCM', () => {
  const p = loadPlayer(true);
  p.voice(true);
  p.speak(1);
  p.render(1.25);
  const count = p.underruns();
  expect(count).toBeGreaterThanOrEqual(outputRate * 0.25);
  p.voice(false);
  p.render(0.25);
  expect(p.underruns()).toBe(count);
  expect(p.estimatedUnderruns()).toBe(0);
  expect(p.gaps).toEqual([expect.objectContaining({ kind: 'voice-underrun', frames: count, sampleRate: outputRate })]);
});

test('separates estimated underruns before voice tracking from later active starvation', () => {
  const p = loadPlayer();
  p.speak(1);
  p.render(1.5);
  p.trackVoice();
  p.voice(true);
  p.speak(1);
  p.render(1.25);
  p.voice(false);
  p.render(0.25);

  const estimate = p.estimatedUnderruns();
  expect(estimate).toBeGreaterThanOrEqual(outputRate * 0.5);
  expect(estimate).toBeLessThan(outputRate * 0.51);
  expect(p.gaps).toEqual([expect.objectContaining({ kind: 'voice-underrun', frames: p.underruns() - estimate })]);
});

test('a new call does not inherit the previous call’s priming state', () => {
  const p = loadPlayer(true);
  p.voice(true);
  p.speak(1);
  p.render(0.5);
  p.voice(false);
  p.voice(true);
  p.render(0.7);
  expect(p.underruns()).toBe(0);
  p.speak(1);
  p.render(1.1);
  expect(p.underruns()).toBeGreaterThan(0);
});
