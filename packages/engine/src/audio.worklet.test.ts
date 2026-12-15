// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { createPcmRing, pcmHeader, pcmRate, writePcm } from './pcm-ring';

const outputRate = 48000;
const block = 128;

function loadPlayer() {
  let Player: any;
  const source = readFileSync(new URL('./audio.worklet.js', import.meta.url), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(
    class { port: any = {}; },
    (_name: string, cls: unknown) => { Player = cls; },
    outputRate,
  );
  const player = new Player();
  const ring = createPcmRing(1);
  player.port.onmessage({ data: { ring, sourceRate: pcmRate, prebuffer: pcmRate * 0.9 } });
  const render = (seconds: number) => {
    for (let i = 0; i < Math.ceil((seconds * outputRate) / block); i++) {
      player.process([], [[new Float32Array(block), new Float32Array(block)]]);
    }
  };
  const speak = (seconds: number) => writePcm(ring, new Uint8Array(seconds * pcmRate * 2).fill(1));
  const underruns = () => Atomics.load(ring.header, pcmHeader.underrun);
  return { render, speak, underruns };
}

test('idle gaps between bursts are not underruns', () => {
  const p = loadPlayer();
  for (let call = 0; call < 3; call++) {
    p.speak(2);
    p.render(2.5);
    p.render(20); // idle time between calls
  }
  expect(p.underruns()).toBe(0);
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
