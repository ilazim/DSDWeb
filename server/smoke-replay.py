#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later

"""Offline check and EOF smoke against an already-built native dsd-neo."""

import argparse
import os
import shutil
import struct
import subprocess
import tempfile
import wave
from pathlib import Path


def invoke(server, config, env, action, *args):
    return subprocess.run(
        [server, action, "--config", config, *args],
        env=env,
        capture_output=True,
        timeout=25,
    )


def require_result(result, label, status, message):
    text = (result.stdout + result.stderr).decode("utf-8", errors="replace")
    if result.returncode != status or message not in text:
        raise SystemExit(f"{label}: unexpected result (exit {result.returncode})\n{text}")


def check_wav(server, config, decoder, env):
    fixture = config.with_name("fixture.wav")
    with wave.open(str(fixture), "wb") as output:
        output.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
        output.writeframes(bytes(48000 * 2))

    # The original WAV config has no `source` key and must still work.
    config.write_text(
        f"decoder={decoder}\ninput=fixture.wav\nmode=p25-phase1\ntimeout_seconds=20\n",
        encoding="utf-8",
    )
    require_result(invoke(server, config, env, "check"), "WAV check", 0, "preflight passed")
    result = invoke(server, config, env, "replay")
    require_result(result, "WAV replay", 0, "replay exited successfully")
    if not any(b"End of " in line and b"fixture.wav" in line for line in result.stderr.splitlines()):
        raise SystemExit("replay did not report WAV EOF")
    print("Headless preflight and WAV EOF smoke passed.")


def check_rtl_config(server, config, decoder, env):
    config.write_text(
        f"decoder={decoder}\nsource=rtl\nrtl_serial=1234\nfrequency_hz=851375000\n"
        "gain_db=27\nppm=-3\nmode=p25-phase1\n",
        encoding="utf-8",
    )
    require_result(invoke(server, config, env, "check"), "RTL check", 0, "preflight passed")
    require_result(
        invoke(server, config, env, "replay"), "RTL replay rejection", 1, "replay requires source=wav or source=iq"
    )
    print("RTL serial/tuning options passed native preflight without opening a receiver.")


def check_iq(server, config, decoder, env, fixture_directory):
    for name in ("p25p1_c4fm_vc.iq.json", "p25p1_c4fm_vc.iq"):
        shutil.copyfile(fixture_directory / name, config.with_name(name))
    config.write_text(
        f"decoder={decoder}\nsource=iq\ninput=p25p1_c4fm_vc.iq.json\n"
        "mode=p25-phase1\ntimeout_seconds=8\n",
        encoding="utf-8",
    )
    require_result(invoke(server, config, env, "check"), "I/Q check", 0, "preflight passed")
    output = config.with_name("p25.pcm")
    require_result(
        invoke(server, config, env, "replay", "--pcm", output), "I/Q replay", 0, "replay exited successfully"
    )
    data = output.read_bytes()
    # The pinned clear fixture has a single P25 Phase 1 call and yields 1.8 s of mono voice.
    if not 16000 <= len(data) <= 48000 or len(data) % 2:
        raise SystemExit(f"unexpected P25 8 kHz mono PCM size: {len(data)} bytes")
    samples = [sample for (sample,) in struct.iter_unpack("<h", data)]
    nonzero = sum(sample != 0 for sample in samples)
    peak = max(map(abs, samples))
    if nonzero < 4000 or peak < 1000:
        raise SystemExit(f"P25 PCM was silent or too short: {nonzero} nonzero samples, peak {peak}")
    require_result(
        invoke(server, config, env, "replay", "--pcm", output), "PCM collision", 1, "cannot create PCM output"
    )
    if output.read_bytes() != data:
        raise SystemExit("existing PCM file was modified")
    config.with_name("p25p1_c4fm_vc.iq").unlink()
    require_result(invoke(server, config, env, "check"), "I/Q missing data", 1, "decoder failed")
    print(f"Clear P25 I/Q replay: {len(data)} PCM bytes, {nonzero} nonzero samples, peak {peak}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", type=Path, help="built dsdweb-headless executable")
    parser.add_argument("decoder", type=Path, help="native dsd-neo from the pinned submodule")
    parser.add_argument("--fixtures", type=Path, help="pinned dsd-neo tests/fixtures/iq directory")
    args = parser.parse_args()
    server = args.server.resolve(strict=True)
    decoder = args.decoder.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="dsdweb smoke ") as temporary:
        config = Path(temporary) / "receiver.conf"
        env = os.environ.copy()
        env["DSD_NEO_CONFIG"] = str(config.with_name("must-not-be-loaded.ini"))
        env["DSD_NEO_API_PORT"] = "must-not-enable-an-api"
        check_wav(server, config, decoder, env)
        check_rtl_config(server, config, decoder, env)
        if args.fixtures:
            check_iq(server, config, decoder, env, args.fixtures)


if __name__ == "__main__":
    main()
