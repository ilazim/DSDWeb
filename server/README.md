# Headless receiver CLI

`dsdweb-headless` runs one foreground `dsd-neo` decoder on Windows or Linux. It receives from one named RTL-SDR or replays a local discriminator WAV or I/Q capture. It opens no network listener: the decoder's TCP API and uploads are disabled, and inherited `DSD_NEO_*` settings are cleared. Use a trusted local config and decoder executable.

## Build

Use Rust 1.74 or later. From the repository root:

```sh
cargo build --release --locked --offline --manifest-path server/Cargo.toml
cargo test --locked --offline --manifest-path server/Cargo.toml
```

This builds the Rust CLI without downloading dependencies. Separately, use the native **DSD-neo v2.14.1** build at the repository's `third_party/dsd-neo` pin (`da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6`). Keep the native Windows release's DLLs alongside `dsd-neo.exe`; on Linux point `decoder` to the native executable or the extracted release's `AppRun` with its library tree. The native release or build supplies the decoder and its platform dependencies; the Rust CLI does not install them or verify their provenance. Source builds for `receive` need RTL-SDR support. The Linux release may also require host `libusb-1.0.so.0`.

## Receive with a named RTL-SDR

Create `receiver.conf` with your own dongle's exact USB serial and tuning. Native `dsd-neo --rtl-list` lists the attached dongles and their serials when you choose to enumerate hardware.

```ini
decoder=/opt/dsd-neo/dsd-neo
source=rtl
rtl_serial=00000001
frequency_hz=851375000
gain_db=27
ppm=-3
mode=p25-phase1
```

Use `decoder=C:\path\to\bin\dsd-neo.exe` on Windows. The config is UTF-8, one `key=value` per line, with `#` comment lines. Relative file paths inside it resolve from that file's directory. Serial, frequency, gain, and PPM are required: the serial is 1–127 printable ASCII bytes excluding `:` and `"`; the frequency is 1,000,000–2,200,000,000 integer Hz (actual coverage depends on the tuner); gain is `0` for automatic or `1`–`49` integer dB; and PPM is `-1000`–`1000`. The native decoder uses an exact serial selector, including for all-numeric serials. It rejects missing or duplicate serials rather than switching to a device index. The CLI requests 48 kHz DSP bandwidth and leaves bias tee off.

```sh
server/target/release/dsdweb-headless check --config receiver.conf
server/target/release/dsdweb-headless receive --config receiver.conf --pcm received.pcm
```

On Windows PowerShell use `.\server\target\release\dsdweb-headless.exe` in place of the executable above. `check` validates config and runs the native CLI preflight; it does not open the dongle or establish hardware readiness. Add `timeout_seconds=120` to impose a two-minute limit on the whole `receive` session, including attempts and waits.

DSD-neo monitors USB sample progress and can reset and reopen an eligible stalled receiver itself. If the native process exits with status `1`, the supervisor reaps it and waits before opening the same serial with the same tuning. There are at most five retries per `receive` invocation, with delays of 1, 2, 4, 8 and 8 seconds. The pinned native CLI also uses exit `1` for some startup errors, so they share that limited budget. A normal exit, other exit code, process launch error, manual stop or whole-session timeout does not cause a retry. The supervisor does not use RF or audio activity to detect a stall, and cannot diagnose a native hang that never exits; configure `timeout_seconds` if the invocation must end by a specific time.

## Replay a local capture

For I/Q, set `source=iq` and `input` to an upstream `.json` sidecar with its data file in place. The decoder opens the capture referenced by the sidecar and replays once at real-time speed. For a mono discriminator WAV, use `source=wav` (the default) and `input=/path/to/discriminator.wav`; existing WAV configurations still work. The decoder accepts `mode=auto` (default), `p25-phase1`, or `dmr`. Both replay types have a 60-second default limit; set `timeout_seconds` between `1` and `86400` for a different limit.

```ini
decoder=/opt/dsd-neo/dsd-neo
source=iq
input=../captures/voice.iq.json
mode=p25-phase1
timeout_seconds=30
```

```sh
server/target/release/dsdweb-headless check --config replay.conf
server/target/release/dsdweb-headless replay --config replay.conf --pcm voice.pcm
```

`--pcm <new-file>` works with `replay` and `receive` and writes the decoder's raw audio to a new file. The path is relative to the shell's working directory; an existing file is never overwritten. Receive retries append to the same open file, with no silence or timestamps added for gaps. Audio is discarded when the flag is omitted. P25 Phase 1 produces 8 kHz signed 16-bit little-endian mono PCM; DMR produces 8 kHz signed 16-bit little-endian interleaved stereo. For `auto`, the file carries the decoder preset's native output without conversion or a format header. Files can be empty or partial if there was no decoded audio, startup failed, or the session ended early. A successful exit alone does not imply voice was decoded.

## Stop and verify

Use Ctrl+C on either platform, Ctrl+Break on Windows, or send `SIGTERM` to the Rust process on Linux. On Linux the supervisor forwards `SIGTERM` to the decoder; on Windows Ctrl+C may also reach the decoder through the same console. The supervisor waits up to 500 ms for an interrupted decoder, then force-terminates and allows up to two seconds to observe and reap its exit. An ordinary interrupt returns `130`. A timeout force-terminates the decoder and returns a failure. These bounds apply to the direct native decoder, not to arbitrary programs or launchers that spawn a process tree. Closing a Windows console window or force-killing the supervisor does not run this cleanup.

Run the hardware-free smoke using Python 3, a built CLI, and the pinned decoder plus its upstream `tests/fixtures/iq` directory:

```sh
python3 server/smoke-replay.py server/target/release/dsdweb-headless \
  /opt/dsd-neo/dsd-neo --fixtures third_party/dsd-neo/tests/fixtures/iq
```

```powershell
python server/smoke-replay.py .\server\target\release\dsdweb-headless.exe C:\path\to\bin\dsd-neo.exe --fixtures third_party\dsd-neo\tests\fixtures\iq
```

The smoke checks WAV EOF and RTL config preflight. With `--fixtures`, it checks clear P25 I/Q replay against a non-silent PCM sample count and rejects a missing I/Q data file and an occupied PCM output path. It passed with v2.14.1 on Windows x86-64 and Ubuntu 24.04 x86-64 in WSL. Use a Linux-native `TMPDIR` for the smoke under WSL if WAV replay through a mounted Windows drive is slow. The smoke does not start `receive`, enumerate USB devices, or exercise live RF. This CLI is a local receiver runner; it has no client or remote hosting integration.
