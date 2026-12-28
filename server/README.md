# Headless receiver CLI

`dsdweb-headless` runs one foreground `dsd-neo` decoder on Windows or Linux. It receives from one named RTL-SDR or replays a local discriminator WAV or I/Q capture. Decoder uploads are disabled and inherited `DSD_NEO_*` settings are cleared. The decoder API is off in normal runs; the optional local telemetry mode uses an authenticated IPv4 loopback connection. Use a trusted local config and decoder executable.

For listener pairing and operation of the complete private Windows or Linux x64 server, start with the [headless receiver guide](../docs/guide/HEADLESS_RECEIVER.md) and the [portable package runbook](lan/PACKAGE.md).

## Build

Use Rust 1.74 or later. From the repository root:

```sh
cargo fetch --locked --manifest-path server/Cargo.toml
cargo build --release --locked --offline --manifest-path server/Cargo.toml
cargo test --locked --offline --manifest-path server/Cargo.toml
```

Run `cargo fetch` once to populate the local Cargo cache; the build and tests then work offline. Separately, use the native **DSD-neo v2.14.1** build at the repository's `third_party/dsd-neo` pin (`da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6`). Keep the native Windows release's DLLs alongside `dsd-neo.exe`; on Linux point `decoder` to the native executable or the extracted release's `AppRun` with its library tree. The native release or build supplies the decoder and its platform dependencies; the Rust CLI does not install them or verify their provenance. Source builds for `receive` need RTL-SDR support. The Linux release may also require host `libusb-1.0.so.0`.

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

## Local telemetry for a host process

```sh
server/target/release/dsdweb-headless replay --config replay.conf --telemetry
```

`--telemetry` also works with `receive`. Launch the CLI as a local child process and continuously drain stdout for newline-delimited `health` and `live` (`status`, `system`, and `call`) messages using [`packages/remote/src/protocol.ts`](../packages/remote/src/protocol.ts). The `system` frame is limited to the native receiver's protocol, sync type, and centre frequency. A `health.up` value indicates fresh authenticated decoder status; it does not mean there is RF or voice. The feed clears on teardown and labels receiver retries. The native API can miss short, unpaced WAV runs; use real-time I/Q replay to test live messages.

In this mode the Rust CLI opens only the native decoder's authenticated loopback telemetry subscription. It allocates a fresh local port and OS-random credential for each child, requires authenticated native protocol 1, and does not forward commands, raw decoder output, or the credential. The stdout stream is for a local parent process, not a network endpoint. Treat its call activity summaries as local only: the pinned native API's `enc:false` covers both unknown and clear calls, so call identities are removed and unresolved verdicts remain `null`. The existing Remote role filter denies unresolved and unauthorized call metadata. `--telemetry` and `--pcm` cannot be combined; this mode neither reads PCM nor grants audio rights.

From a checkout with the normal pnpm dependencies installed, run the schema and role-filter smoke against the pinned clear P25 fixture (use the `.exe` path on Windows):

```sh
corepack pnpm --package=esbuild@0.27.7 dlx esbuild server/smoke-telemetry.ts \
  --bundle --platform=node --outfile=build/headless-smoke-telemetry.cjs
node build/headless-smoke-telemetry.cjs server/target/release/dsdweb-headless \
  /opt/dsd-neo/dsd-neo third_party/dsd-neo/tests/fixtures/iq
```

The [portable LAN host](lan/PACKAGE.md) and [loopback compatibility test](lan/README.md) consume this feed using the existing invite admission, LAN bridge, and signed WebRTC session. The Rust CLI itself opens no Remote listener.

## Opt-in clear audio

The desktop build uses the [native patch series](patches/dsd-neo/) based on the same dsd-neo commit. Apply it to a development clone:

```sh
git clone --no-hardlinks third_party/dsd-neo build/dsd-neo-native-dev
git -C build/dsd-neo-native-dev switch -c dsdweb/native-clear-pcm da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6
git -C build/dsd-neo-native-dev am "$(pwd)"/server/patches/dsd-neo/*.patch
cmake -S build/dsd-neo-native-dev -B build/dsd-neo-native -DCMAKE_BUILD_TYPE=Release \
  -DDSD_ENABLE_NATIVE_CLEAR_PCM=ON -DDSD_ENABLE_API=ON -DBUILD_TESTING=ON \
  -DDSD_FORCE_RADIO_PIPELINE=ON -DDSD_AUDIO_BACKEND=none -DDSD_ENABLE_TERMINAL_UI=OFF \
  -DDSD_ENABLE_RTLSDR=OFF -DDSD_ENABLE_AIRSPY=OFF -DDSD_ENABLE_SOAPYSDR=OFF
cmake --build build/dsd-neo-native --target dsd-neo dsd-neo_test_dmr_synth_gen
python3 server/smoke-clear-pcm.py build/dsd-neo-native/apps/dsd-cli/dsd-neo third_party/dsd-neo/tests/fixtures/iq \
  --dmr-generator build/dsd-neo-native/tests/dsd-neo_test_dmr_synth_gen
```

Use the native pin's build prerequisites and dependency pins (`tools/ci-dependency-pins.env` in the native clone). With its patched `decoder`, use `replay --config replay.conf --clear-pcm` with `source=iq` and either `mode=p25-phase1` or `mode=dmr`. Use a trusted reader on stdout: the opt-in adds private `clear-pcm` and `clear-pcm-reset` records alongside Remote v3 telemetry. Each audio record carries an epoch, slot, group, source, 8 kHz position, explicit `clear` verdict, and exactly 160 signed little-endian samples. These records do not travel on Remote data channels.

P25 Phase 1 remains replay-only and checks one 180 ms voice unit at a time. DMR supports standard repeater group voice with separate slots. It requires a checked clear opening voice header and agreement from the same superframe's checked embedded LC before sending PCM. It holds up to one 360 ms superframe per slot. Missing opening headers, private calls, invalid or conflicting signaling, direct mode, and vendor-specific calls without the standard checked evidence do not qualify. A slot boundary invalidates that slot's queued audio; an input interruption or native stream gap clears both slots. The normal decoder's receive rules, audio mutes, and privacy checks still apply.

For fixed-channel DMR reception, build with `-DDSD_ENABLE_RTLSDR=ON -DDSD_REQUIRE_RTLSDR=ON`. Use `receive --config receiver.conf --clear-pcm` with `source=rtl`, `mode=dmr`, the exact `rtl_serial`, and explicit `dmr_cc` and `dmr_tg`. Rust validates scope again before forwarding PCM. A native device failure ends this audio attempt; the receiver CLI's usual restart budget still applies to ordinary `receive` and `--telemetry`. See [the loopback launcher](lan/README.md#named-rtl-sdr-dmr-receive) for the one-device listening grant.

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
