# DSDWeb

DSDWeb is a browser-based digital voice decoder, in the spirit of DSDPlus and DSD-FME, that works on any operating
system. The [dsd-neo](https://github.com/arancormonk/dsd-neo) decoder is compiled to WebAssembly and runs in the
browser. Signals come from an RTL-SDR over WebUSB, line-in or a virtual audio cable, a WAV file, or a network stream
through a small local bridge. Accounts sync settings, radio profiles, talkgroup lists and trunking systems.

The first target is Windows 10/11 with desktop Chrome and Edge. macOS, Linux, Android, Firefox and Safari come later.

Planned: an instance with a radio can share it with other users, who connect directly to it from a browser or the
Android app, over the internet or on a LAN without an account. See the [Roadmap](#roadmap).

![The Monitor view after replaying a P25 Phase 1 test recording](docs/screenshots/monitor-dark.png)

| Light | Amber | Red |
| --- | --- | --- |
| ![Light theme](docs/screenshots/monitor-light.png) | ![Amber theme](docs/screenshots/monitor-amber.png) | ![Red theme](docs/screenshots/monitor-red.png) |

The screenshots show a replay of a test recording from the dsd-neo fixtures. Pick a color theme in the top bar,
or choose System to follow the operating system's light or dark setting.

## Status

**Phase 1: repository and toolchain.** The React app shows browser isolation status. The separate
WebAssembly engine build and its tests exercise decoding in Node, Chromium and Edge. The decoder is not yet connected to the app UI.

Feasibility and implementation results:

| Milestone | State | Results |
| --- | --- | --- |
| 0.1 dsd-neo built to WebAssembly, decoding in Node and the browser | Working: 18/18 upstream I/Q fixture tests pass; output matches the official Windows build | [spikes/engine/RESULTS.md](spikes/engine/RESULTS.md) |
| 0.1 codec2 (M17 voice) and WAV input | Working: P25 Phase 1 and DMR voice decode from WAV in Chrome and Edge; M17 voice with codec2 1.2.0 | [spikes/deps/RESULTS.md](spikes/deps/RESULTS.md) |
| 0.2 RTL-SDR over WebUSB | Working: live P25 Phase 1 control channel decoded in Chrome and Edge with no transfer errors or overruns; 20/20 retunes in each browser (about 180 ms, about 1.4 s when the dongle's -9 fault forces a reopen). 10-minute runs deferred to Phase 7; the libusb approach is not pursued | [spikes/rtl/RESULTS.md](spikes/rtl/RESULTS.md) |
| 0.3 Threads, performance and CPU budget | Measured: full-rate replay at 10–21× real time in Chrome and Edge; paced decode uses 14–27% of one CPU thread | [spikes/perf/RESULTS.md](spikes/perf/RESULTS.md) |
| 2. Engine worker and control/telemetry | Dedicated worker and typed client for file replay, dsd-neo commands and telemetry | [packages/engine/API-TRANSPORT.md](packages/engine/API-TRANSPORT.md) |
| 2. Voice playback | Decoded voice plays through an AudioWorklet with volume, mute and underrun/overrun counters | [packages/engine/AUDIO.md](packages/engine/AUDIO.md) |
| 3. Live inputs | Microphone or virtual cable input with level and polarity; RTL-SDR over WebUSB with live retune, gain, PPM and recovery from dongle control faults. The controls are not in the app yet | [AGENTS.md](AGENTS.md#live-inputs) |
| 4. Decoder console | Source, call cards, system and site, activity history, audio, spectrum, waterfall, constellation and eye diagram | `apps/web/` |
| 5. Accounts and sync | Local IndexedDB store with an offline queue, last-write-wins sync and dsd-neo CSV import/export; Supabase migration with owner-only access. Not connected to a hosted project yet | [supabase/README.md](supabase/README.md) |

## Roadmap

| Phase | Scope |
| --- | --- |
| 7. Hardening | Long live runs in Chrome and Edge, voice following on real systems, in-band trunking, performance |
| 8. Host and protocol | Share a receiver: direct WebRTC streams of live data and audio, with permissions enforced by the host |
| 9. Membership, roles and relay | Invites, built-in and custom roles, control lock, audit log; a TURN relay for connections that can't go direct |
| 10. Web client mode | Connect to a shared receiver from any modern browser, including Firefox and Safari |
| 11. Android app | Client-only app (sideloaded APK, Android 8+) with background audio and an optional activity notification |
| 12. Host extras | Several receivers per host, listener delay, host dashboard, host health |
| 13. Headless host | A Linux service (x86-64 and Raspberry Pi) that runs the decoder and only feeds clients |
| 14. Native Android | A native Kotlin client with the same protocol |

The design, permissions and milestones are in [docs/remote-access.md](docs/remote-access.md).

## Layout

| Path | What |
| --- | --- |
| `apps/web/` | React, Vite and TypeScript app |
| `packages/engine/` | WebAssembly build and TypeScript loader |
| `packages/inputs/` | WAV/PCM reader, microphone and RTL-SDR (WebUSB) inputs, capability checks |
| `packages/shared/` | Engine API types, sync row schemas and dsd-neo CSV formats |
| `packages/sync/` | Local IndexedDB store and Supabase sync adapter |
| `supabase/` | Database migrations and account setup |
| `bridge/` | Placeholder for the local network bridge |
| `third_party/`, `patches/dsd-neo/` | Pinned upstream submodules and the dsd-neo patch series |
| `tests/`, `spikes/` | Regression tests and Phase 0 experiments |
| `tools/` | Portable Windows setup and the emsdk version pin |

## Build and test

Use Node 24, CMake, Ninja, Git and the Emscripten version in `tools/emsdk-version`. On Windows, the
portable setup needs no admin rights; run it once if you do not already have `.tools`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\setup-toolchain.ps1
Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1
git submodule update --init --recursive
corepack pnpm install --frozen-lockfile
corepack pnpm build:engine
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:e2e
```

On Linux, install and activate the pinned emsdk, set `EMSDK` to its directory, and use the same pnpm
commands. Run `corepack pnpm exec playwright install --with-deps chromium msedge` before the browser tests.
On Windows the browser tests use installed Google Chrome and Microsoft Edge. They generate the P25 and DMR
discriminator WAVs from the submodule I/Q fixtures with the Node WebAssembly CLI.

Run `corepack pnpm --filter @dsdweb/web dev` for the web skeleton. Both Vite dev and preview set COOP and COEP.
The Node CLI and browser ES module are under `packages/engine/dist/{node,browser}/`, with a `.wasm` next to
each JavaScript entry point. See [AGENTS.md](AGENTS.md) for patch maintenance and shared-machine job scheduling.

## License

DSDWeb is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)). See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for upstream attributions and licensing caveats.

Receiving and decoding radio traffic is regulated differently in each country. Check your local laws.
