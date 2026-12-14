# Phase 0.1 — Codec2 and discriminator WAV input

## Build

- dsd-neo v2.14.1, worktree `third_party/dsd-neo-wt/deps`, branch `dsdweb/deps`, HEAD `3de36a2` (the existing `dsdweb/wasm` patch). The Codec2 and WAV work required no additional dsd-neo changes. `git format-patch` for `dsdweb/wasm..dsdweb/deps` returned no patches.
- Codec2 [`1.2.0`](https://github.com/drowe67/codec2/tree/1.2.0), commit `06d4c11e699b0351765f10398abb4f663a984f36` (only release tag returned by `git ls-remote --tags --refs`), LGPL-2.1. Built static with `-pthread -msimd128` and installed `libcodec2.a` (1,545,652 bytes), headers and CMake metadata into `build/wasm/prefix-deps`. The build script stages Codec2 under `build/wasm/deps-codec2-src` and runs upstream's codebook generator via Node/Emscripten. It bypasses the upstream cross-build assumption of a native, suffixless generator on the host.
- dsd-neo's `cmake/FindCODEC2.cmake` skips host pkg-config when cross-compiling and searches for `codec2/codec2.h` or `codec2.h` and a library named `codec2/codec2` or `codec2`. The CMake log shows `Found CODEC2: …/prefix-deps/lib/libcodec2.a` and `Codec2 available: ON (M17 voice)`.
- Windows; Emscripten 7.0.5, CMake 4.5.1, Node 24.24.0. Chrome 158 and Edge 159 both reported `crossOriginIsolated=true` and a usable `SharedArrayBuffer`.

| Wasm file | Bytes | Existing no-Codec2 equivalent |
| --- | ---: | ---: |
| `build/wasm/deps-dsdneo/apps/dsd-cli/dsd-neo.wasm` | 4,449,735 | 4,260,908 |
| `build/wasm/deps-web/dsd-neo.wasm` | 4,449,735 | 4,260,908 |

## Input and fixture provenance

`docs/cli.md` documents `-i file.wav` for 48 kHz mono discriminator audio. `src/core/audio/dsd_audio.c` recognizes WAV-family containers, opens them through libsndfile, rejects multichannel input, and uses the header's sample rate. `src/dsp/dsd_symbol.c` reads samples with `sf_read_short` and stages resampling as needed. The docs also describe `-s` for alternate rates and support for legacy headerless PCM16LE captures. The test WAVs are all 48 kHz mono signed PCM16LE.

`make-wavs.mjs` uses the official native v2.14.1 executable to demodulate each existing I/Q fixture in its own mode and write the discriminator audio with `-6`. The exact argument pattern is `--frontend none <mode> -o null -6 <output.wav> --iq-replay <fixture.iq.json>`. The `-6` output is the FSK discriminator signal before the audio monitor filters, not synthesized speech. No custom FM discriminator or gain/level adjustment was needed. P25 C4FM comes from the off-air P25 IF capture documented in upstream `tools/build_iq_fixtures.py`; `dmr_voice_synth` is a generated voice-channel fixture. The upstream recording called `dmr_voice` yielded control messages and zero voice PCM in a native I/Q trial.

For off-air DMR voice, `make-wavs.mjs` also retrieves `dmr/dmr_1_48000.raw` from [dsd-samples at `33170291d7d5185c73e06c3eb440513791c237b1`](https://github.com/szechyjs/dsd-samples/tree/33170291d7d5185c73e06c3eb440513791c237b1/dmr), checks SHA-256 `07e0a88c207b68e048a8b8ac9b949c189ea6830fcdbc1a4c632a9a327a83bfcd`, and adds a 44-byte WAV header without modifying the samples. The `.raw` download and derived recordings are local test artifacts in `results/wav`.

| WAV | Bytes | Source |
| --- | ---: | --- |
| `p25p1_c4fm_vc.wav` | 286,124 | Native `-6`, `-f1` |
| `dmr_voice_synth.wav` | 420,524 | Native `-6`, `-fs` |
| `dmr_1_48000.wav` | 2,650,096 | Off-air raw recording plus WAV header |
| `nxdn48.wav` | 574,124 | Native `-6`, `-fi` |
| `dstar.wav` | 382,124 | Native `-6`, `-fd -Z` |
| `ysf.wav` | 574,124 | Native `-6`, `-fy` |

## Reproduction

From `F:\Workspace\DSDWeb`, initialize the toolchain in each PowerShell shell:

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1
git ls-remote --tags --refs https://github.com/drowe67/codec2.git
git clone --depth 1 --branch 1.2.0 https://github.com/drowe67/codec2.git third_party\codec2 # if absent
$env:ELECTRON_RUN_AS_NODE = '1'
$heavyExe = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\OpenChamber Server.exe'
$heavyCli = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\resources\app.asar.unpacked\node_modules\@openchamber\web\build\bin\heavy.cjs'
& $heavyExe $heavyCli wait 'deps: build Codec2 and dsd-neo'
# Substitute the ticket printed by wait. Claim within two minutes.
& $heavyExe $heavyCli claim BUILD_TICKET -- powershell -NoProfile -ExecutionPolicy Bypass -File spikes\deps\build-engine.ps1
```

In a separate background shell with the environment initialized, run `node spikes\server.mjs 8788`. Then, in the initialized foreground shell:

```powershell
& $heavyExe $heavyCli wait 'deps: final off-air DMR verification'
# Use Start-Process with an explicit wait on Windows so the claim stays in the foreground.
$verify = Start-Process -FilePath $heavyExe -ArgumentList ('"{0}" claim VERIFY_TICKET -- powershell -NoProfile -ExecutionPolicy Bypass -File spikes\deps\verify.ps1' -f $heavyCli) -PassThru
$verify.WaitForExit()
$verify.ExitCode
git -C third_party\dsd-neo-wt\deps format-patch dsdweb/wasm..dsdweb/deps -o F:\Workspace\DSDWeb\patches\dsd-neo-deps
```

Stop the static server after verification. `verify.ps1` runs these exact commands in order:

```powershell
$native = 'spikes\engine\downloads\dsd-neo-win\bin\dsd-neo.exe'
$wasm = 'build\wasm\deps-dsdneo\apps\dsd-cli\dsd-neo.js'
node spikes\deps\make-wavs.mjs $native
node spikes\deps\run-fixtures.mjs $wasm
node spikes\deps\run-browser.mjs
node spikes\deps\compare-native.mjs $native $wasm spikes\deps\results\browser.json
```

The browser test opens port 8788 in headless Chrome and Edge through DevTools ports 9311 and 9312 respectively. It writes the files to Emscripten FS and calls the normal CLI entry point, capturing binary stdout with `Module.stdout` on the voice cases. The decoder runs `--frontend none <mode> -o - -i <wav>` for WAVs and `--frontend none -fz -Z -o - --iq-replay <m17.iq.json>` for M17. A voice case requires exit 0, the expected decoded text, and nonempty PCM with at least one nonzero sample. M17 additionally requires `CODEC2:` lines.

## M17 Codec2

The official Windows executable ships `codec2.dll` and imports `codec2_decode`, `codec2_create`, `codec2_destroy`, `codec2_encode`, and `codec2_samples_per_frame`. Inspect the imports with:

```powershell
& "$env:EMSDK\upstream\bin\llvm-readobj.exe" --coff-imports spikes\engine\downloads\dsd-neo-win\bin\dsd-neo.exe |
    Select-String 'codec2' -Context 0,6
```

The native executable and Codec2-enabled wasm emitted 43,520 PCM bytes apiece, with 136 `CODEC2: … (3200)` lines and 12 `SRC: N0CALL` matches apiece. Both browser PCM files were byte-identical to Node's; normalized native/Node text matched. Wasm and native PCM differed by at most 13 sample units (79.1 dB SNR). The existing Node wasm build without Codec2 printed 136 payload lines but emitted zero PCM bytes on the same fixture; the log lines alone do not establish voice decode.

```powershell
node --input-type=module -e "import {spawnSync} from 'node:child_process'; const r=spawnSync(process.execPath,['build/wasm/dsdneo/apps/dsd-cli/dsd-neo.js','--frontend','none','-fz','-Z','-o','-','--iq-replay','third_party/dsd-neo/tests/fixtures/iq/m17.iq.json']); console.log({exit:r.status,pcmBytes:r.stdout.length,codec2Lines:(r.stderr.toString().match(/CODEC2:/g)??[]).length});"
```

## Evidence files

- `build/deps-codec2-build.log`, `build/deps-dsdneo-build.log`: Codec2 install and CMake configuration/build.
- `results/iq/summary.json`: 18 upstream I/Q regex checks and their match counts.
- `results/browser.json`: browser case results and environment; `results/compare/`: raw logs/PCM for each target plus `summary.json` with normalized text and sample comparisons.
- `results/verify.log`: verification command output.

PCM differences are computed as signed int16 samples in the shared prefix, with length equality checked separately. Text comparison removes ANSI sequences, timestamps, paths, platform banners, blank lines and trailing whitespace; it preserves decoded payloads, ordering and repeated lines. Raw logs are saved alongside the comparisons.

## Verification results

| Check | Result |
| --- | --- |
| Upstream I/Q replay checks in Node wasm | 18/18 |
| Chrome 158: nine I/Q regressions, six WAVs and M17 Codec2 | 16/16 |
| Edge 159: nine I/Q regressions, six WAVs and M17 Codec2 | 16/16 |

**The browser WAV exit criterion passed.** Off-air P25 Phase 1 and off-air DMR each decoded to nonzero voice PCM in Chrome and Edge on Windows. All six WAVs and M17 passed on all four runtimes. Each row emitted the same number of PCM bytes in native, Node, Chrome and Edge, and both browsers matched Node's PCM byte for byte on every row.

| Input | Native | Node | Chrome | Edge | PCM bytes per runtime | Native vs wasm max sample delta | SNR | Normalized text, native vs Node |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- |
| P25 Phase 1 C4FM WAV | Pass | Pass | Pass | Pass | 28,800 | 1 | 102.4 dB | Identical |
| DMR synthetic WAV | Pass | Pass | Pass | Pass | 101,760 | 1 | 103.0 dB | Different |
| DMR off-air WAV | Pass | Pass | Pass | Pass | 599,040 | 1 | 103.3 dB | Different |
| NXDN48 WAV | Pass | Pass | Pass | Pass | 75,520 | 0 | Identical | Identical |
| D-STAR WAV | Pass | Pass | Pass | Pass | 36,160 | 1 | 104.1 dB | Identical |
| YSF WAV | Pass | Pass | Pass | Pass | 78,400 | 1 | 102.0 dB | Identical |
| M17 I/Q | Pass | Pass | Pass | Pass | 43,520 | 13 | 79.1 dB | Identical |

P25, NXDN48, D-STAR, YSF and M17 normalized text was identical across all four. Synthetic DMR printed differing repetitions of `SLCO NULL` lines. The off-air DMR full logs differ, but the ordered 954 `AMBE` payload lines were identical across all four. The browser timings in `verify.log` are end-to-end for the CLI call and its per-byte stdout capture; WAV cases ran at roughly 0.5–0.9× real time in this harness. They establish WAV decode, not live input throughput.

The static server was stopped after verification. No task-specific dsd-neo commits were needed; the `patches/dsd-neo-deps` export is empty.
