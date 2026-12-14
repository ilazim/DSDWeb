// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { wavDecodeArgs } from './index';

it('builds the P25 CLI arguments without splitting a filename', () => {
  expect(wavDecodeArgs('p25-phase1', '/work/voice sample.wav')).toEqual([
    '--frontend', 'none', '-f1', '-o', '-', '-i', '/work/voice sample.wav',
  ]);
});

it('uses the DMR mode flag', () => {
  expect(wavDecodeArgs('dmr', '/work/dmr.wav')[2]).toBe('-fs');
});
