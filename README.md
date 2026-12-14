# DSDWeb

DSDWeb is a browser-based digital voice decoder, in the spirit of DSDPlus and DSD-FME, that works on any operating
system. The [dsd-neo](https://github.com/arancormonk/dsd-neo) decoder is compiled to WebAssembly and runs in the
browser. Signals come from an RTL-SDR over WebUSB, line-in or a virtual audio cable, a WAV file, or a network stream
through a small local bridge. Accounts sync settings, radio profiles, talkgroup lists and trunking systems.

The first target is Windows 10/11 with desktop Chrome and Edge. macOS, Linux, Android, Firefox and Safari come later.

## Status

**Phase 0: feasibility spikes.** Nothing here is a usable app yet.

| Spike | State | Results |
| --- | --- | --- |
| 0.1 dsd-neo built to WebAssembly, decoding in Node and the browser | Working: 18/18 upstream I/Q fixture tests pass; output matches the official Windows build | [spikes/engine/RESULTS.md](spikes/engine/RESULTS.md) |
| 0.1 codec2 (M17 voice) and WAV input | Working: P25 Phase 1 and DMR voice decode from WAV in Chrome and Edge; M17 voice with codec2 1.2.0 | [spikes/deps/RESULTS.md](spikes/deps/RESULTS.md) |
| 0.2 RTL-SDR over WebUSB | In progress | `spikes/rtl/` |
| 0.3 Threads, performance and CPU budget | In progress | `spikes/perf/` |

## Layout

| Path | What |
| --- | --- |
| `tools/` | Portable Windows toolchain setup (`setup-toolchain.ps1`, `env.ps1`, pinned `emsdk-version`) and `fetch-third-party.ps1` |
| `patches/dsd-neo/` | DSDWeb's changes to dsd-neo, as a `git am` patch series on top of v2.14.1 |
| `spikes/engine/` | Build scripts for mbelib-neo, libsndfile and dsd-neo (wasm), fixture runner, native comparison, benchmarks, browser harness |
| `spikes/server.mjs` | Local static server with the COOP/COEP headers that SharedArrayBuffer needs |

## Building the spikes (Windows, no admin rights needed)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\setup-toolchain.ps1   # Git, CMake, Ninja, Node, emsdk into .tools\
powershell -NoProfile -ExecutionPolicy Bypass -File tools\fetch-third-party.ps1 # dsd-neo + patches, mbelib-neo, libsndfile
powershell -NoProfile -ExecutionPolicy Bypass -File spikes\engine\build-mbelib.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File spikes\engine\build-sndfile.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File spikes\engine\build-dsdneo.ps1
.tools\node\node.exe spikes\engine\run-fixtures.mjs
```

## License

DSDWeb is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)), the same as dsd-neo.
Third-party components keep their own licenses: dsd-neo (GPL-3.0-or-later), mbelib-neo (GPL-2.0-or-later, with
pffft-neo), libsndfile (LGPL-2.1-or-later), codec2 (LGPL-2.1), @jtarrio/webrtlsdr (Apache-2.0). Full notices will be
collected before the first release.

Receiving and decoding radio traffic is regulated differently in each country. Check your local laws.
