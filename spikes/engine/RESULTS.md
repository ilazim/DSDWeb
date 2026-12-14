# Phase 0.1 / 0.3 engine results (dsd-neo v2.14.1 → WebAssembly)

Machine: Ryzen 7 7800X3D, 32 GB, Windows. emsdk 7.0.5, Node 24.24.0, Chrome 158, Edge 159.

## Build

- Whole dsd-neo CLI compiles and links with Emscripten (`build-dsdneo.ps1` for Node, `link-web.ps1` for the browser ES module).
- `dsd-neo.wasm` 4.1 MB (about 1 MB compressed), JS glue 115 KB.
- OpenSSL replaced by stubs (`src/crypto/wasm_crypto_stubs.c`): M17 signature check reports VERIFY ERR, sealed backups unavailable.

## Decode correctness (`run-fixtures.mjs`, Node)

18/18 of dsd-neo's own I/Q fixture tests pass with the upstream regexes and minimum counts:
P25p1 C4FM voice/control/IMBE, P25p1 CQPSK, P25p2 control, DMR voice, DMR Tier III, NXDN48, NXDN96,
D-STAR AMBE, YSF, dPMR, M17, EDACS, ProVoice, TETRA sync and speech, auto mode.

## Same output as the official Windows build (`compare-native.mjs`)

Against `dsd-neo-msvc-x86_64-native-v2.14.1.zip` on 9 recordings:
- Text/event output identical on all 9 (timestamps and paths removed).
- Decoded audio identical in length; sample values identical or off by at most 1 LSB (SNR 100–104 dB), consistent with
  floating-point differences between MSVC and clang/wasm.

## Speed (`bench.mjs`, 5-minute repeated recordings, voice output on)

| Mode | Native × real time | wasm (Node) × real time | wasm/native time |
| --- | --- | --- | --- |
| P25p1 C4FM | 67 | 41 | 1.65 |
| P25p1 CQPSK | 105 | 61 | 1.74 |
| DMR | 67 | 37 | 1.79 |
| NXDN48 | 62 | 35 | 1.76 |
| TETRA 72 kHz | 69 | 28 | 2.45 |
| Auto on P25 | 62 | 39 | 1.60 |

## Browser (`browser.html` + `run-browser.mjs`, headless, served by `spikes/server.mjs` with COOP/COEP)

- `crossOriginIsolated=true` and SharedArrayBuffer available on localhost in Chrome and Edge.
- 9/9 cases pass in both browsers (P25p1 voice, IMBE, CQPSK, P25p2, DMR voice, NXDN48, D-STAR, YSF, TETRA speech).
- Short fixtures run 5–16× real time including module start-up (each case instantiates a fresh module).

## Caveats still open

- DevTools 4× CPU throttling (`--cpu-throttle 4`) barely changed results: it slows the page's main thread, while the
  engine runs in pthread workers. It is not a valid slow-laptop stand-in; use OS CPU limits instead.
- The fixtures are captured after the front end's decimation (48–72 kHz, `post_mute_pre_widen`), so these numbers skip
  the RTL-SDR front end at 1.0–2.4 MS/s. The live CPU budget needs a full-chain measurement.
