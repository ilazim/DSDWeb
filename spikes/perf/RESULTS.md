# Phase 0.3 — Windows CPU budget for full-rate I/Q replay

Measured on the Ryzen 7 7800X3D (8 physical cores, 16 logical processors), Windows, with dsd-neo v2.14.1, emsdk 7.0.5, Node 24, headless Chrome 158 and Edge 159. This measures the full sample-rate **DSP replay path**, including CU8 widening, Fs/4 mixing, half-band decimation, the I/Q rate step and decode. It excludes USB transfers, browser-to-engine live ingest, the product UI/audio device, and a live tuner. A capped replay uses the same CPU quota for every browser process and worker; it can backpressure and catch up, so EOF and elapsed time do not establish a live input-ring drop rate.

## Method and reproduction

In PowerShell, from `F:\Workspace\DSDWeb`, initialize **each shell**. The first command below starts the static server in its own shell; leave it running for the browser commands.

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1
node spikes/perf/server.mjs
```

In the measurement shell initialize and define the queue command:

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1
$env:ELECTRON_RUN_AS_NODE = '1'
$exe = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\OpenChamber Server.exe'
$heavy = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\resources\app.asar.unpacked\node_modules\@openchamber\web\build\bin\heavy.cjs'
```

Before each `claim` below, run `& $exe $heavy wait 'perf: reproduce Phase 0.3'` and replace `TICKET` with the newly issued token within two minutes. Keep the claim running until the invoked program exits. The rows and decoder logs are saved under `spikes/perf/runs/` independently of the queue wrapper's output.

```powershell
& $exe $heavy claim TICKET -- node spikes/perf/make-iq.mjs 120
& $exe $heavy claim TICKET -- node spikes/perf/measure.mjs
& $exe $heavy claim TICKET -- powershell -NoProfile -ExecutionPolicy Bypass -File spikes/perf/run-paced-and-caps.ps1
& $exe $heavy claim TICKET -- powershell -NoProfile -ExecutionPolicy Bypass -File spikes/perf/run-options.ps1
& $exe $heavy claim TICKET -- powershell -NoProfile -ExecutionPolicy Bypass -File spikes/perf/run-cap-search.ps1
node spikes/perf/measure.mjs --runtime chrome,edge --isolation
node spikes/perf/summarize.mjs
```

The generator interpolates P25p1 C4FM voice, synthetic DMR voice and real-air TETRA speech fixtures with a polyphase windowed sinc, moves each channel to −Fs/4 and adds seeded Gaussian wideband noise (σ = 3 CU8 counts per quadrature). The recordings last exactly 120 seconds and are 245,760,000 / 491,520,000 / 576,000,000 bytes per mode at 1.024 / 2.048 / 2.4 MS/s. The label `post_mute_pre_widen` is the actual raw RTL CU8 capture point; the original fixtures happened to use the same label with `base_decimation=1`. These sidecars use `fs4_shift_enabled` and `combine_rotate_enabled`, and forced nominal-rate chains to keep the requested driver rate and avoid the separate high-rate replay-only resampler. Verify `Rate chain:` and the full sample count in each log. The requested rates are RTL-SDR hardware rates; dsd-neo's standard 48/72 kHz live presets can program different rates.

| Mode | 1.024 MS/s | 2.048 MS/s | 2.4 MS/s |
|---|---|---|---|
| P25 / DMR | ÷16, 64 kHz ×3/4 → 48 kHz | ÷32, 64 kHz ×3/4 → 48 kHz | ÷32, 75 kHz ×16/25 → 48 kHz |
| TETRA | ÷8, 128 kHz ×9/16 → 72 kHz | ÷16, 128 kHz ×9/16 → 72 kHz | ÷32, 75 kHz ×24/25 → 72 kHz |

The runner checks exit 0, protocol-specific marker counts and EOF at the exact expected sample count. `-Z -o null` enables diagnostic voice frame output and avoids an audio device. Windows Job Object basic accounting sums user and kernel CPU over all threads and descendant processes, including those that exited. Processes are attached while suspended. Native and Node wall times include process launch, file open and final sampling delay; browser wall time starts at `callMain` after worker preload and placing the complete file in MEMFS. Browser CPU subtracts a snapshot just before decode from one immediately after. Peak CPU is the largest complete ~1 second sample delta. The full browser tree includes unrelated browser housekeeping inside that temporary profile, and short background bursts affect peak values. The percentages use one logical processor as 100%; divide by 16 for the machine share. These are single runs per cell.

## Full-chain throughput, unpaced

Cells are **× real time / CPU seconds per radio second**. All 36 logs reached EOF, exited 0 and had matching decode counts across runtimes: 200 P25 group voice markers, 245 DMR VC6 markers, 888 good TETRA speech frames on each file. The first run's browser JSON stored OS snapshots in the same property as the EOF sample count and incorrectly printed FAIL. `summarize.mjs` verifies those rows from their original decoder logs; the runner now stores snapshots separately. The original matrix's Chrome 2.4 MS/s TETRA timing (10.30× / .159) came from the queue job output; its JSON was later overwritten by the first relinked-baseline option test (11.48× / .134).

| MS/s | Mode | Native | Node wasm | Chrome wasm | Edge wasm |
|---:|---|---:|---:|---:|---:|
| 1.024 | P25 | 57.24 / .020 | 24.03 / .061 | 21.28 / .074 | 21.27 / .075 |
| 1.024 | DMR | 57.08 / .021 | 22.28 / .064 | 18.64 / .083 | 21.25 / .071 |
| 1.024 | TETRA | 48.13 / .022 | 16.21 / .082 | 14.92 / .100 | 14.91 / .098 |
| 2.048 | P25 | 48.22 / .024 | 17.15 / .086 | 14.92 / .106 | 14.21 / .106 |
| 2.048 | DMR | 48.58 / .025 | 16.22 / .086 | 14.93 / .101 | 15.71 / .095 |
| 2.048 | TETRA | 41.73 / .028 | 11.29 / .117 | 10.67 / .139 | 11.48 / .131 |
| 2.4 | P25 | 41.59 / .027 | 15.40 / .097 | 12.98 / .119 | 12.96 / .122 |
| 2.4 | DMR | 41.46 / .026 | 14.66 / .095 | 12.98 / .119 | 12.44 / .129 |
| 2.4 | TETRA | 41.53 / .029 | 10.16 / .144 | 10.30 / .159 | 11.06 / .137 |

## Real-time CPU budget

`--iq-replay-rate realtime` paces the reader to the capture's sample clock. TETRA was the heaviest mode in the full-rate tests, so it was used to characterize paced CPU at all three rates. All six finished in 120.19–120.38 seconds with 888 good frames and exact sample counts.

| MS/s | Browser | Avg % of one logical core | Peak % of one logical core | Avg % of machine | Peak % of machine |
|---:|---|---:|---:|---:|---:|
| 1.024 | Chrome | 14.00 | 141.88 | 0.88 | 8.87 |
| 1.024 | Edge | 14.75 | 91.98 | 0.92 | 5.75 |
| 2.048 | Chrome | 16.89 | 127.37 | 1.06 | 7.96 |
| 2.048 | Edge | 21.18 | 117.21 | 1.32 | 7.33 |
| 2.4 | Chrome | 18.46 | 133.69 | 1.15 | 8.36 |
| 2.4 | Edge | 26.63 | 154.36 | 1.66 | 9.65 |

## Slow-machine stand-in

`JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` hard cap is machine-wide (1% on 16 logical processors is nominally 0.16 logical-CPU seconds/s). Pass here means all 888 markers, EOF on the expected sample count, exit 0 and ≤1% excess elapsed wall time; no drop/overrun lines appeared. Initial comparisons used Chrome. A scheduler quota on this Ryzen preserves burst execution at the native clock and is not a calibrated model for an old CPU or a thermal limit.

| MS/s | Chrome at 3% cap, wall seconds | Chrome at 1% cap, wall seconds |
|---:|---:|---:|
| 1.024 | 120.84 (pass) | 120.42 (pass) |
| 2.048 | 120.82 (pass) | 120.92 (pass) |
| 2.4 | 120.17 (pass) | 120.62 (pass) |

Two additional 120-second Chrome runs at the highest rate verified the configured Job CPU cap via `QueryInformationJobObject`. Both decoded all 888 frames, but fell behind and failed the timing criterion. The observed 2.4 MS/s threshold is **above 0.75% and at or below 1%**; at the two lower rates, 1% passed and no lower cap was tested. This is a single-run bracket, so it does not establish a stable minimum over repeated runs.

| MS/s | Machine cap | Wall seconds | × real time | Avg machine CPU | Drop/overrun lines |
|---:|---:|---:|---:|---:|---:|
| 2.4 | 0.75% | 157.13 | 0.764 | 0.67% | 0 |
| 2.4 | 0.50% | 265.19 | 0.453 | 0.41% | 0 |

## Build options and FFT

The radio front end links its own `dsd-neo_pffft` target and uses pffft-neo for radio spectrum/metrics transforms (`rtl_fft_cache.h`, `rtl_metrics.cpp`, `rtl_wideband_spectrum.cpp`). The bundled pffft-neo copies in both dsd-neo and mbelib-neo select SSE1 (x86) or NEON (Arm) in `src/simd/pf_float.h`, else `pf_scalar_float.h`; neither copy has a `__wasm_simd128__` backend. `-msimd128` can still affect Clang auto-vectorization, and is present in the existing mbelib-neo build. The `no-simd` option isolates dsd-neo compile flags while linking the existing dependency archives; it does not produce a SIMD-free end-to-end artifact. The option runner uses the same TETRA 2.4 MS/s replay in Chrome and tracks the Wasm linear memory separately from OS working set, which includes the 576 MB I/Q file and browser process overhead and can double-count shared pages.

| Option | Wall (s) | × real time | CPU s/radio s | .wasm bytes | Initial → final heap (MiB) | Worker objects / started | Peak job working set (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline: `-O3`, SIMD, growth, 256 MiB, pool 8 | 9.643 | 12.444 | .120 | 4,260,908 | 256 → 256 | 8 / 4 | 1,365 |
| `-O2` compile, `-O3` link | 10.045 | 11.946 | .126 | 4,006,865 | 256 → 256 | 8 / 4 | 1,358 |
| `-flto` in dsd-neo | 9.638 | 12.451 | .126 | 4,577,274 | 256 → 256 | 8 / 4 | 1,358 |
| Omit `-msimd128` in dsd-neo | 10.043 | 11.949 | .128 | 4,044,093 | 256 → 256 | 8 / 4 | 1,361 |
| Fixed 256 MiB (growth off) | 10.044 | 11.948 | .125 | 4,260,907 | 256 → 256 | 8 / 4 | 1,364 |
| Growable ArrayBuffers (`=2`) | 10.048 | 11.942 | .127 | 4,260,908 | 256 → 256 | 8 / 4 | 1,365 |
| 64 MiB initial, growth, pool 3 | 10.856 | 11.054 | .140 | 4,260,908 | 64 → 133 | 4 / 4 | 1,349 |

All variants decoded 888 good frames. The relinked baseline's first run was 10.455 s (11.478×, .134 CPU s/radio s); the worker probe then recognized only the old string-form start message, so the table uses the instrumented 9.643 s repeat. That baseline swing is larger than most apparent option differences. `started` counts distinct workers sent the Emscripten pthread run message, including the proxied main; it is not a census of Chromium OS threads. This count was directly verified on TETRA; P25/DMR were not rerun with the corrected worker instrumentation. Pool 3 dynamically created a fourth worker. The heap reading is its committed addressable length at the two observations, not allocator utilization.

**Recommendation:** Keep the `-O3` SIMD baseline for now; trial `-O2` if the ~6% size saving matters, and verify a four-worker pool before making it the default.

## Production isolation

Both browsers on `http://localhost:8790` reported `crossOriginIsolated=true` and `typeof SharedArrayBuffer === 'function'` with `COOP: same-origin` and `COEP: credentialless`; both ran the threaded engine. Evidence: `spikes/perf/runs/{chrome,edge}-isolation.json`. The proposed Cloudflare Pages rules are in `spikes/perf/cloudflare/_headers`; copy that file to the Pages static output root for deployment. Deployment needs access to the user's Cloudflare account/Pages project and its HTTPS URL for validation. Supabase auth popup/redirect and third-party resource behavior on that origin were not tested. COOP isolation can affect popup opener relationships independently of COEP.

## CPU budget for the plan

On the Windows Ryzen 7 7800X3D, headless Chrome and Edge processed full-rate 1.024–2.4 MS/s P25, DMR and TETRA at 10.3–21.3× real time. In two-minute paced TETRA runs the browser tree averaged 14–27% of one logical CPU (0.9–1.7% of the host), with maximum one-second samples of 92–154% of one logical CPU. Chrome completed two-minute TETRA runs at all three rates under a 1% machine-wide Windows CPU quota within 1% of real time and with the same good-frame counts. This suggests a modern low-power Windows laptop with spare CPU capacity is plausible, but it is an estimate: the quota does not emulate a different processor's core speed or cache, and replay does not measure USB/WebUSB delivery, product UI/audio overhead or whether live buffers overrun.
