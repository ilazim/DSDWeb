# Phase 0.2: RTL-SDR in the browser

**Current hardware target:** 390.450 MHz P25 Phase 1 control channel, manual gain 28 dB, correction +46 ppm. The user granted WebUSB in both persistent profiles. The current runs target **two minutes**; the plan's ten-minute live-decode exit criterion remains open.

### Native reference and browser permission

- **Dongle required:** inside a claimed slot, `powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\native-reference.ps1`. This runs the official executable with `--frontend none -f1 -o null -i rtl:0:390.45M:28:46:48:0:2` for a 60-second host window. [`native-reference.stderr.log`](native-reference.stderr.log) reports 28.00 dB, +46 ppm, capture center **390,834,000 Hz** (Fs/4 offset), **780 P25p1 TSBK sync lines**, one dropped acquisition sync, and no matching CRC-error log lines. Control-channel identity: **NAC C7F, WACN BEE00, SYSID C7B, RFSS 001, site 014**. The bounded script terminates the console process at the deadline, so a graceful aggregate error footer was not collected; the counts above come from log lines. `node spikes/rtl/summarize.mjs` reproduces the log counts without the dongle.
- Chrome and Edge both enumerated RTL2838 serial `00000001` on `http://localhost:8789` in the window and in a dedicated worker. Edge completed a sample read after the grant; the pre-settings probe read 131,072 bytes. WebUSB control transactions intermittently returned `NetworkError` in both browsers. The vendor-transfer wrapper retries register reads/writes, and USB teardown logs failures while still attempting to close the handle.
- The initial short, single-outstanding-read Edge 2.4 MS/s smoke recorded **23,789,568 USB bytes vs 29,565,120 nominal**, **344 discontinuities**, **44,340 missing bytes modulo 256**, and **zero ring overrun bytes**. The engine counter saw the same 344 discontinuities. Teardown reported a WinUSB control-write failure. This diagnostic run is in `radio-edge-counter-48-2400000-5s.json`; it is not a two-minute result. The revised probe queues eight outstanding USB bulk reads.
- **Chrome and Edge both passed the two-minute live decode:** 1,612 TSBK sync lines each (about 13.3/s vs about 13.0/s native), matching all five identity fields, no dropped acquisition syncs or CRC-error lines, no short USB transfers, no USB transfer failures, and no shared-ring overruns. Each decoder's shutdown footer reports one header error, zero irrecoverable header errors, and zero audio errors. Capture tune calculated by the driver: **390,833,909.599 Hz**; manual 28 dB and +46 ppm. CPU: **14.2% Chrome, 17.1% Edge** of one logical CPU. See the two `radio-*-live-48-0-120s.json` files.
- All 12 raw and combined counter runs completed. At **1.024 MS/s** neither browser showed any counter discontinuities. Raw PLL frequency was **390,449,919.779 Hz** at each rate. Combined capture PLL frequencies were **390,705,912.993**, **390,961,906.206**, and **391,049,910.740 Hz**, respectively, including Fs/4. See the saved measurement table below.
- **Retune latency remains unmeasured.** Both first attempts tuned the engine to 390.500 MHz, but the first live retune failed at WebUSB register `0x3e20` while reapplying unchanged PPM. The worker was changed to skip redundant PPM and sample-rate writes. On the retry, both browsers failed at the initial USB register write (`USB_SYSCTL`, `0x2000`) before streaming. Power-cycle the dongle (unplug and reconnect), then retry the `retunes` group with no other SDR process running.

### Location of counter discontinuities (saved JSON only)

| Browser | Rate (MS/s) | Combined USB → engine | Raw USB alone |
| --- | ---: | --- | --- |
| Chrome | 2.048 | 1 gap in first 32,768 bytes, by 7.755 ms | 1 gap; location unavailable |
| Chrome | 2.400 | 1 gap in first 32,768 bytes, by 6.895 ms | 2 gaps; locations unavailable |
| Edge | 2.048 | 1 gap in first 32,768 bytes, by 7.730 ms | 1 gap; location unavailable |
| Edge | 2.400 | 1 gap in first 32,768 bytes, by 6.615 ms | 1 gap; location unavailable |

For all four higher-rate combined runs, `startStats` already contains the final USB and engine gap counts. **Every observed combined-run gap was in the first transfer after `resetBuffer()`; none was detected later.** This is consistent with a FIFO startup transient. The saved raw runs contain totals only, so they cannot establish whether any raw-run gap was mid-stream or whether the FIFO reset caused it. Future runs save `counterGaps` with zero-based received-byte offset, one-based transfer number, host completion time in milliseconds from stream start, and the expected/received bytes. Completion time is a transfer-level timestamp, not the exact instant of the missing sample. The first 4,096 events are saved; counts cover every detected gap.

### Retune and teardown audit

- The previous worker checked for commands twice: once to decide whether to drain bulk reads, then again to enter the command loop. A pthread could publish a command between these checks, causing register writes while bulk reads were still in flight. The consumer now drains **after** observing the command and **before** applying it. The bulk reader tracks both the active read and queued reads; teardown waits for all of them to settle.
- In webrtlsdr 3.0.7, `RTL2832U.close()` awaits tuner power-down before it releases interface 0 or closes the device. The observed `0x120` error can occur at the first power-down I²C write, skipping both library cleanup calls. The old local fallback still attempted `USBDevice.close()`; the logs do not prove a leaked handle. Cleanup now attempts tuner power-down, explicit release of interface 0 if it is claimed, and device close independently, logging each failure. Failed initialization uses the same USB release/close path. These changes fix the identified ordering and cleanup gaps; they have not been verified on the dongle, and neither gap is proven to have caused the later `0x2000` failure.

### Updated reproduction after grant

Keep `node spikes/server.mjs 8789` running. Use `powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\hardware-runs.ps1 matrix` with the dongle attached and both headful browser windows closed. The script obtains a separate claimed slot per browser run. It runs Chrome and Edge P25 first, then Chrome's three pairs of counter runs, Edge at 2.4 MS/s then its other rates, 20 retunes per browser, and the Chrome JSPI comparison. Asyncify runs only after JSPI returns zero. Independent groups: `live`, `chrome`, `edge`, `retunes`, `a`. No additional chooser click is needed when the existing profiles retain their grants. `node spikes/rtl/summarize.mjs` needs no dongle. Live transfers are RF IQ, so test-mode discontinuity counts do not apply; the live run reports USB transfer failures/short reads, nominal byte deficit and exact shared-ring overrun bytes. An independent counter run exercises data continuity.

## Reproduce

Run from `F:\Workspace\DSDWeb`, using the environment setup at the start of each PowerShell terminal:

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1
```

1. **Dongle, no click:** `spikes\engine\downloads\dsd-neo-win\bin\dsd-neo.exe --rtl-list` listed `RTL2838UHIDIR`, serial `00000001`; `node spikes/rtl/probe-node.mjs` opened the same device using `usb@3.3.1` and `@jtarrio/webrtlsdr@3.0.7`. Output is in [`probe-node.json`](probe-node.json): `R820T`, 1,024,000 complex samples/s, actual tune 99,499,995.117 Hz for 99.5 MHz, 131,072 bytes, 173 distinct byte values. This proves a USB sample read and tuner control; the tuned frequency and varied values alone do not identify a broadcast station.
2. **No dongle or click for builds:** `npm --prefix spikes ci`; then fetch libusb with `git clone --depth 1 --branch v1.0.29 https://github.com/libusb/libusb.git build/wasm/rtl-libusb-src`. From a claimed queue slot, run `powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\build-all.ps1`. The scripts build B into `build/wasm/rtl-web` and the A probes into `build/wasm/rtl-a`. Vendored librtlsdr sources are already in the RTL worktree; a separately cloned Osmocom checkout is not used by the build.
3. **Server and grant check:** `node spikes/server.mjs 8789`. In another terminal run `node spikes/rtl/permission.mjs chrome` and `node spikes/rtl/permission.mjs edge` with the **dongle** plugged in. See [`permission-chrome.json`](permission-chrome.json) and [`permission-edge.json`](permission-edge.json). Before the manual grant, the CDP chooser did not supply a device and both HKCU policy-key creation attempts returned access denied. The JSON now records the post-grant enumeration.
4. **Dongle and human click:** run `powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\open-connect.ps1 chrome`. In the window, click **Connect**, select the Realtek/RTL2838 device (serial `00000001` when shown), confirm, and wait for the JSON result. Close that browser window to release the dongle and profile. Repeat with `edge`. The same `http://localhost:8789` origin and persistent profile must be used for follow-up runs. Report the exact chooser contents if the device is missing, or the JSON error if the worker fails.

To claim a heavy slot for builds and measurements:

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
$exe = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\OpenChamber Server.exe'
$queue = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\resources\app.asar.unpacked\node_modules\@openchamber\web\build\bin\heavy.cjs'
& $exe $queue wait 'rtl: build the browser probes'
& $exe $queue claim <TICKET> -- powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\build-all.ps1
```

## B: in-page rtl_tcp

The browser-only `rtltcp:webusb:12340:<freq>:<gain>:<ppm>:<bw>` endpoint replaces the socket with two rings in the shared wasm heap. There is no listener on port 12340; the number is an input-spec placeholder. The dedicated USB worker writes `RTL0`, tuner metadata and `cu8` bytes into the receive ring; dsd-neo's existing rtl_tcp path writes its five-byte commands into the other ring. The existing capture/DSP path, signed PPM/gain units and manual tune scheduler still apply. Sample copies happen in the USB worker and engine reader pthread; the page handles only UI and status. One engine instance supports one session; reload for a new session. B is the recommended path to finish validating first because it keeps the protocol and DSP code paths in use while avoiding cross-thread WebUSB calls on the page.

**Synthetic browser smoke, no dongle or chooser required:** run `node spikes/rtl/run-radio.mjs chrome synthetic 6` and `node spikes/rtl/run-radio.mjs edge synthetic 6` in a claimed slot. Both completed with exit code 0. The engine sent sample rate 1,536,000, gain 22.9 dB for a 22 dB request, first capture tune 99,884,000 Hz for a 99.5 MHz request, and second capture tune 100,484,000 Hz for a 100.1 MHz request. The capture frequency includes dsd-neo's Fs/4 offset. Chrome dequeued 24,707,072 bytes and Edge 23,920,640 bytes; both recorded zero synthetic-counter discontinuities and zero bytes rejected by the shared ring. This verifies command routing, sample ingestion, and retuning to the simulated tuner. It cannot establish USB loss, RF latency or performance. See `radio-chrome-synthetic-48-0.json` and `radio-edge-synthetic-48-0.json`.

`DSD_NEO_RTL_TESTMODE` in dsd-neo sends rtl_tcp command `0x07`. The counter harness can also hold the hardware in that mode, writing demod page 0 register `0x19 = 0x07`. Counters check both raw USB and the bytes read by the wasm transport, and the ring records exact bytes rejected for overrun. An 8-bit ramp cannot detect a loss of exactly 256×N bytes. Bytes received versus nominal sample clock are a separate throughput check; host elapsed time and the dongle oscillator do not share a clock, so this cannot resolve every modulo-256 ambiguity. A retune timestamp is taken at the first block enqueued after tuning and flushing USB; it does not measure an RF lock detector or decoder reacquisition.

The supplemental `raw-node.mjs 5` counter attempt did not produce a result file; the Node hardware evidence is the single successful I/Q read in `probe-node.json`.

Example individual hardware run in a claimed slot: `& $exe $queue claim <TICKET> -- F:\Workspace\DSDWeb\.tools\node\node.exe spikes/rtl/run-radio.mjs chrome counter 120 48 2400000`. Use `raw` for only the WebUSB reader, `live` for P25, or `retunes 2` for the 20-retune sequence with a two-second post-sequence tail. Snapshot CPU can omit processes that exit during the interval. Browser `getGain()` reports the driver's selected input setting; the R820T WebUSB driver maps 28 dB to LNA and mixer code 8 with an IF VGA code of 8. The observed frequency is the driver’s PLL calculation, not an independent RF frequency measurement.

## A: libusb WebUSB plus vendored librtlsdr

The worktree bundles the patched Osmocom 2.0.3 source under `android/third_party/librtlsdr`; its transfer, cancellation and teardown changes are listed in `packaging/librtlsdr-PATCHES.txt`. Built that tree and libusb v1.0.29 (`15a7ebb4d426c5ce196684347d2b7cafad862626`) using native Windows Emscripten commands and a minimal POSIX libusb config. `-matomics` was required by Emscripten's `atomic.h` for this backend. The standalone synchronous bulk-read harness links in both modes and is intended to run in a dedicated worker. The upstream libusb backend proxies calls to the main **wasm runtime** in a pthread build; its copy into the wasm heap is visible in `usbi_em_copy_from_dataview`. This spike has not built a threaded dsd-neo variant for A.

| Standalone probe | Wasm bytes | JS bytes | USB throughput |
| --- | ---: | ---: | --- |
| JSPI | 99,472 | 79,559 | Chrome supports JSPI; `rtlsdr_open: -1`, no bytes |
| Asyncify | 159,850 | 83,216 | Skipped because JSPI did not open the device |

The Asyncify Wasm is 60,378 bytes larger (+60.7%) for this harness. These are standalone artifact sizes; they are not the added size of a fully linked engine or evidence of runtime speed. `hardware-runs.ps1 matrix` uses the granted Chrome profile and starts the two-minute probes automatically. JSPI compatibility with the threaded engine remains unverified.

## What's open

- **Ten-minute validation:** repeat live P25 and the counter checks; the two-minute runs do not meet the original duration criterion.
- **Retune latency:** after the dongle is power-cycled, verify the updated cleanup and run the 20-retune sequence in each browser.
- **Approach A:** diagnose `rtlsdr_open: -1` under Chrome JSPI; the 2.4 MS/s run never started. Asyncify remains untested on hardware.

<!-- measured-runs -->

## Saved measurement results

| Browser / input | Rate (MS/s) | Run result | USB bytes / nominal | USB discontinuities (mod-256 byte deficit) | Engine bytes / discontinuities | Transport overflow bytes | CPU (% of one logical CPU) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| chrome / counter | 1.024 | [Completed](radio-chrome-counter-48-1024000-120s.json) | 247,463,936 / 247,480,945 | 0 (0) | 247,431,168 / 0 | 0 | 8.4 |
| chrome / counter | 2.048 | [Completed](radio-chrome-counter-48-2048000-120s.json) | 495,026,176 / 495,060,603 | 1 (36) | 494,993,408 / 1 | 0 | 13.3 |
| chrome / counter | 2.400 | [Completed](radio-chrome-counter-48-2400000-120s.json) | 580,583,424 / 580,624,944 | 1 (72) | 580,550,656 / 1 | 0 | 14.5 |
| chrome / jspi | 2.400 | [Exit -1](radio-chrome-jspi-48-2400000-120s.json) | — / — | — (—) | — / — | — | 12.7 |
| chrome / live | 1.536 | [Completed](radio-chrome-live-48-0-120s.json) | 371,589,120 / 371,630,884 | RF I/Q | 371,572,736 / RF I/Q | 0 | 14.2 |
| chrome / raw | 1.024 | [Completed](radio-chrome-raw-48-1024000-120s.json) | 245,760,000 / 245,776,835 | 0 (0) | — / — | — | 3.1 |
| chrome / raw | 2.048 | [Completed](radio-chrome-raw-48-2048000-120s.json) | 491,487,232 / 491,521,311 | 1 (88) | — / — | — | 5.0 |
| chrome / raw | 2.400 | [Completed](radio-chrome-raw-48-2400000-120s.json) | 575,963,136 / 576,005,232 | 2 (484) | — / — | — | 5.4 |
| chrome / retunes | 0.000 | [Failed (see JSON)](radio-chrome-retunes-48-0-2s.json) | 0 / 0 | RF I/Q | 0 / RF I/Q | 0 | — |
| edge / counter | 1.024 | [Completed](radio-edge-counter-48-1024000-120s.json) | 247,496,704 / 247,513,528 | 0 (0) | 247,463,936 / 0 | 0 | 7.4 |
| edge / counter | 2.048 | [Completed](radio-edge-counter-48-2048000-120s.json) | 494,796,800 / 494,831,452 | 1 (224) | 494,764,032 / 1 | 0 | 14.1 |
| edge / counter | 2.400 | [Completed](radio-edge-counter-48-2400000-120s.json) | 579,895,296 / 579,936,624 | 1 (72) | 579,862,528 / 1 | 0 | 15.8 |
| edge / live | 1.536 | [Completed](radio-edge-live-48-0-120s.json) | 371,425,280 / 371,451,587 | RF I/Q | 371,408,896 / RF I/Q | 0 | 17.1 |
| edge / raw | 1.024 | [Completed](radio-edge-raw-48-1024000-120s.json) | 245,760,000 / 245,776,425 | 0 (0) | — / — | — | 3.8 |
| edge / raw | 2.048 | [Completed](radio-edge-raw-48-2048000-120s.json) | 491,487,232 / 491,521,147 | 1 (224) | — / — | — | 5.6 |
| edge / raw | 2.400 | [Completed](radio-edge-raw-48-2400000-120s.json) | 575,963,136 / 576,003,384 | 1 (140) | — / — | — | 6.4 |
| edge / retunes | 0.000 | [Failed (see JSON)](radio-edge-retunes-48-0-2s.json) | 0 / 0 | RF I/Q | 0 / RF I/Q | 0 | — |

- **chrome:** WACN: BEE00; SYS: C7B; NAC/CC: C7F; RFSS: 001; Site: 014; 1612 TSBK sync lines, 0 dropped acquisition syncs, 0 matching CRC-error lines. Capture frequency 390833909.5992584 Hz; gain 28 dB; correction 46 ppm.
- **edge:** WACN: BEE00; SYS: C7B; NAC/CC: C7F; RFSS: 001; Site: 014; 1612 TSBK sync lines, 0 dropped acquisition syncs, 0 matching CRC-error lines. Capture frequency 390833909.5992584 Hz; gain 28 dB; correction 46 ppm.
