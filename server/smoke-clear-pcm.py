#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Check the private decoder pipe against the pinned I/Q fixtures. Never log PCM."""

import argparse
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import wave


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


def dmr_fixture(directory, template, generator, name, *options):
    """Use the pinned upstream generator; modulate its 48 kHz discriminator waveform as cu8."""
    wav = directory / f'{name}.wav'
    subprocess.run([str(generator), '-o', wav.name, '-t', '4', '--cc', '2', '--snr', '40',
                    '--seed', '7', '--lead', '0.3', '--tail', '0.2', '--pulse', 'rc', *options],
                   cwd=directory, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=True)
    with wave.open(str(wav)) as source:
        assert (source.getframerate(), source.getsampwidth(), source.getnchannels()) == (48000, 2, 1)
        audio = source.readframes(source.getnframes())
    phase = 0
    iq = bytearray()
    for (sample,) in struct.iter_unpack('<h', audio):
        phase += sample * (1944 * math.tau / (9000 * 48000))
        iq.extend((round(127.5 + 114.75 * math.cos(phase)), round(127.5 + 114.75 * math.sin(phase))))
    meta = json.loads(template.read_text())
    meta.update(data_file=f'{name}.iq', data_bytes=len(iq))
    (directory / meta['data_file']).write_bytes(iq)
    sidecar = directory / f'{name}.iq.json'
    sidecar.write_text(json.dumps(meta))
    return sidecar


def check_dmr_slots(decoder, template, generator, start):
    with tempfile.TemporaryDirectory() as work:
        directory = Path(work)
        dual = dmr_fixture(directory, template, generator, 'dual', '--s2', 'voice')
        records = replay(decoder, dual, '-fs')
        by_slot = [set(), set()]
        for frame in records:
            if frame['type'] != 'clear-pcm':
                continue
            slot = frame['slot']
            assert (frame['tg'], frame['src'], frame['cc']) == (100 + slot, 1001 + slot, 2)
            by_slot[slot].add(frame['samplePos'])
        assert len(by_slot[0] & by_slot[1]) >= 18, 'Both slots must share the same PCM clock'
        assert {frame['slot'] for frame in replay(decoder, dual, '-fs', '-V', '2') if frame['type'] == 'clear-pcm'} == {1}
        for name, options in (('late', ('--no-hdr',)), ('privacy', ('--alg', 'bp')),
                              ('bad-emb', ('--corrupt', '1:0:2:cc'))):
            fixture = dmr_fixture(directory, template, generator, name, *options)
            assert replay(decoder, fixture, '-fs') == [start], f'Unexpected PCM from {name}'
    print('DMR: aligned simultaneous slots; slot mute, missing header, privacy, and invalid EMB checked')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('decoder', type=lambda path: Path(path).resolve(strict=True))
    parser.add_argument('fixtures', type=lambda path: Path(path).resolve(strict=True))
    parser.add_argument('--dmr-generator', type=lambda path: Path(path).resolve(strict=True))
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
    print('P25: no PCM with opt-in disabled, blocked NAC, or reverse mute')

    dmr = args.fixtures / 'dmr_voice_synth.iq.json'
    dmr_start = {'type': 'clear-pcm-start', 'version': 2}
    records = replay(args.decoder, dmr, '-fs')
    assert records.pop(0) == dmr_start
    assert records and records[-1]['type'] == 'clear-pcm-reset', f'Expected slot 1 audio and reset, got {len(records)} records'
    positions = []
    voiced = 0
    for frame in records:
        if frame['type'] == 'clear-pcm-reset':
            assert frame.get('slot', 0) == 0
            continue
        assert set(frame) == {'type', 'verdict', 'protocol', 'slot', 'cc', 'epoch', 'samplePos', 'tg', 'src', 'pcm'}
        assert (frame['type'], frame['verdict'], frame['protocol'], frame['slot'], frame['cc']) == ('clear-pcm', 'clear', 'dmr', 0, 2)
        assert (frame['tg'], frame['src']) == (100, 1001)
        positions.append(frame['samplePos'])
        if max(map(abs, struct.unpack('<160h', bytes.fromhex(frame['pcm'])))) > 128:
            voiced += 1
    assert positions == sorted(set(positions)) and all(pos % 160 == 0 for pos in positions)
    assert voiced >= 10, f'Only {voiced} non-silent DMR frames passed'
    print(f'DMR: {len(positions)} tagged clear frames, {voiced} non-silent; terminating slot reset')
    assert replay(args.decoder, dmr, '-fs', enabled=False) == []
    assert replay(args.decoder, dmr, '-fs', '-q') == [dmr_start]
    print('DMR: no PCM with opt-in disabled or reverse mute')
    with tempfile.TemporaryDirectory() as work:
        directory = Path(work)
        meta = json.loads(dmr.read_text())
        iq = dmr.with_suffix('').read_bytes()
        gap_at = len(iq) // 2
        frequency = meta['center_frequency_hz']
        events = [dict(kind=kind, byte_offset=gap_at, center_frequency_hz=frequency,
                       capture_center_frequency_hz=frequency, sample_rate_hz=48000, reason='usb_recovery')
                  for kind in ('RETUNE', 'RESET')]
        meta.update(version=2, contains_retunes=True, capture_retune_count=1, events=events)
        (directory / meta['data_file']).write_bytes(iq)
        sidecar = directory / dmr.name
        sidecar.write_text(json.dumps(meta))
        gap_records = replay(args.decoder, sidecar, '-fs')
        reset_at = next(i for i, frame in enumerate(gap_records) if frame == {'type': 'clear-pcm-reset'})
        before = [frame for frame in gap_records[:reset_at] if frame['type'] == 'clear-pcm']
        assert 0 < len(before) < len(positions)
        assert not any(frame['type'] == 'clear-pcm' for frame in gap_records[reset_at + 1:])
    print('DMR: recorded USB recovery reset both lanes; no voice resumed without a new checked header')
    if args.dmr_generator:
        check_dmr_slots(args.decoder, dmr, args.dmr_generator, dmr_start)


if __name__ == '__main__':
    main()
