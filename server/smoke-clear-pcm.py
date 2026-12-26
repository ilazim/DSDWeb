#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Check the private decoder pipe against the pinned I/Q fixtures. Never log PCM."""

import argparse
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile


def replay(decoder, fixture, mode, *args, enabled=True):
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith('DSD_NEO_')}
    env['DSD_NEO_NO_BOOTSTRAP'] = '1'
    if enabled:
        env['DSD_NEO_CLEAR_PCM'] = '1'
    with tempfile.TemporaryDirectory() as directory:
        result = subprocess.run(
            [str(decoder), '--frontend', 'none', '--rdio-mode', 'off', '--api', '0',
             mode, '-o', 'null', '--iq-replay', str(fixture), '--iq-replay-rate', 'realtime', *args],
            env=env, cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20,
        )
    if result.returncode != 0:
        raise RuntimeError(f'Decoder exited {result.returncode} on {fixture.name}')
    return [json.loads(line) for line in result.stdout.splitlines()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('decoder', type=lambda path: Path(path).resolve(strict=True))
    parser.add_argument('fixtures', type=lambda path: Path(path).resolve(strict=True))
    args = parser.parse_args()
    clear = args.fixtures / 'p25p1_c4fm_vc.iq.json'
    start = {'type': 'clear-pcm-start', 'version': 1}
    reset = {'type': 'clear-pcm-reset'}

    frames = replay(args.decoder, clear, '-f1')
    assert frames.pop(0) == start
    assert frames and frames[-1] == reset, f'Expected terminating reset after PCM, got {len(frames)} records'
    frames.pop()
    positions = []
    voiced = 0
    for frame in frames:
        if frame == reset:
            continue
        assert set(frame) == {'type', 'verdict', 'slot', 'epoch', 'samplePos', 'tg', 'src', 'pcm'}
        assert (frame['type'], frame['verdict'], frame['slot']) == ('clear-pcm', 'clear', 0)
        assert isinstance(frame['epoch'], str) and int(frame['epoch']) > 0
        assert (frame['tg'], frame['src']) == (1, 1)
        positions.append(frame['samplePos'])
        samples = struct.unpack('<160h', bytes.fromhex(frame['pcm']))
        if max(map(abs, samples)) > 128:
            voiced += 1
    assert positions == sorted(set(positions)) and all(pos % 160 == 0 for pos in positions)
    # The first LDU1/LDU2 establish provenance. Their PCM must never be released retroactively.
    assert positions and positions[0] >= 2 * 9 * 160
    assert voiced >= 10, f'Only {voiced} non-silent frames passed'
    print(f'P25 Phase 1: {len(positions)} tagged clear frames, {voiced} non-silent; terminating reset')

    assert replay(args.decoder, clear, '-f1', enabled=False) == []
    assert replay(args.decoder, clear, '-f1', '--nac-block', '0x293') == [start]
    assert replay(args.decoder, clear, '-f1', '-q') == [start]
    assert replay(args.decoder, args.fixtures / 'dmr_voice_synth.iq.json', '-fs') == [start]
    print('No PCM with opt-in disabled, blocked NAC, reverse mute, or unsupported DMR')


if __name__ == '__main__':
    main()
