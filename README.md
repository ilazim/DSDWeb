# DSDWeb

[![Production: dsdweb.inteser.xyz](https://img.shields.io/badge/Production-dsdweb.inteser.xyz-brightgreen)](https://dsdweb.inteser.xyz/)
[![Preview: dsdweb-preview.lazim99.workers.dev](https://img.shields.io/badge/Preview-dsdweb--preview.lazim99.workers.dev-blue)](https://dsdweb-preview.lazim99.workers.dev/)
[![CI (main)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=main&label=CI%20(main))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Amain)
[![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE)

Decode digital radio voice in your browser with [dsd-neo](https://github.com/arancormonk/dsd-neo),
running in WebAssembly on your device. Use an RTL-SDR over WebUSB, a microphone or line-in
(including virtual audio cables), a WAV or I/Q file, or a network stream through the local bridge.
Decryption keys and recordings stay in this browser unless you export them.

## Try DSDWeb

Open [DSDWeb](https://dsdweb.inteser.xyz/) in desktop Chrome or Edge on Windows 10/11. For a first
decode, pick **WAV file** or **I/Q replay** in **Monitor** and follow the
[quick start](docs/guide/QUICK_START.md). The [user guide](docs/guide/README.md) and
[Wiki](https://github.com/ilazim/DSDWeb/wiki) cover live inputs, trunking and recordings.

Production (`main`) runs without an account. Hosted sign-in, sync and receiver sharing are available on
the separate [preview site](https://dsdweb-preview.lazim99.workers.dev/); see the
[preview README](https://github.com/ilazim/DSDWeb/blob/remote-access/README.md) for pairing instructions.

## What works, by branch

**Status as of 16 December 2026.** **✓** available · **◐** partially available · **—** unavailable.

| Feature | Production (`main`) | Preview (`remote-access`) | Notes |
| --- | :-: | :-: | --- |
| WebAssembly decoder presets: P25 Phase 1/2, DMR, NXDN, D-STAR, YSF, dPMR, M17, EDACS, ProVoice and TETRA | ✓ | ✓ | Recorded-fixture and browser replay coverage; TETRA requires I/Q |
| RTL-SDR, microphone/line-in, WAV, I/Q and network bridge inputs | ✓ | ✓ | The [local bridge](bridge/README.md) accepts rtl_tcp and SDR++ audio and supports rigctl |
| Monitor, signal plots and position map | ✓ | ✓ | Includes call and event logs, signal quality, and exact system names such as DMR Tier III · Capacity Max |
| Audio playback, local WAV recordings, channel maps and talkgroup lists | ✓ | ✓ | Browser-local storage and dsd-neo CSV import/export for lists |
| Device-only decryption keys and encrypted key-file transfer | ✓ | ✓ | Key material stays out of account sync and remote sharing |
| Single-voice in-band trunk following | ✓ | ✓ | Verified on live DMR; P25 in-span voice follow still needs on-air validation |
| Heard tab ([#60](https://github.com/ilazim/DSDWeb/pull/60)) | ✓ | — | Shows systems, talkgroups and radio IDs heard |
| Five new dark themes ([#64](https://github.com/ilazim/DSDWeb/pull/64)) | ✓ | — | Graphite is the default for System dark on production; preview has the earlier themes |
| Hosted email sign-in and sync | — | ✓ | Production sign-in is disabled. Preview sync covers channel maps, talkgroup lists and theme preference; email delivery has limits |
| One-step LAN invites ([#89](https://github.com/ilazim/DSDWeb/pull/89)) | — | ✓ | The local HTTPS bridge handles pairing. Neither device needs an account or a manual exchange of connection details |
| Internet sharing with per-member signaling | — | ◐ | Host signs in; recipient opens one link, scans a QR code or pastes a key while signed out. Invites pin the host key ([#68](https://github.com/ilazim/DSDWeb/pull/68)); direct WebRTC uses STUN. TURN relay is planned |
| Remote roles, revocation, audit, control lock and persistent bans | — | ✓ | Host-enforced access; browser replay and hosted access-control checks passed. Bans persist on the host profile for LAN devices and internet accounts ([#78](https://github.com/ilazim/DSDWeb/pull/78)) |
| Remote live data/audio, event history, client recording, alerts and bandwidth modes | — | ✓ | Tested with browser replays; availability depends on the role. Alerts include radio IDs and text keywords ([#71](https://github.com/ilazim/DSDWeb/pull/71)); bandwidth modes include Text only, with per-mode bitrate caps ([#72](https://github.com/ilazim/DSDWeb/pull/72)) |
| Remote receiver controls and host-managed radio names | — | ✓ | Permission-gated tuning, trunking actions, list edits and session controls ([#77](https://github.com/ilazim/DSDWeb/pull/77)); host-assigned names in permitted calls and events ([#81](https://github.com/ilazim/DSDWeb/pull/81)) |
| Remote-only view for phones and tablets ([#85](https://github.com/ilazim/DSDWeb/pull/85)) | — | ✓ | Covered in mobile-sized browser tests; physical-device acceptance is pending |
| Remote waterfall, constellation and eye plots ([#74](https://github.com/ilazim/DSDWeb/pull/74)) | — | ✓ | Available to permitted clients on the preview site; local Monitor plots are separate |
| Listener delay | — | ✓ | Configurable per role; exercised in browser tests |
| Multiple shared receivers, host dashboard, receiver health and Wake Lock ([#65](https://github.com/ilazim/DSDWeb/pull/65)) | — | ✓ | Deployed to preview. Two replay sources tested; two-radio validation pending. |
| RTL-SDR recovery after a USB fault ([#79](https://github.com/ilazim/DSDWeb/pull/79)) | — | ✓ | Retries on the same authorized dongle when it has an unambiguous serial number; physical unplug/replug validation pending |
| Browsing, playing and downloading recordings from the host ([#76](https://github.com/ilazim/DSDWeb/pull/76)) | — | ✓ | Role-scoped on preview, including WAV download; permission-gated local client recording is also available there |
| Simultaneous voice decoders in one tuner span ([#34](https://github.com/ilazim/DSDWeb/issues/34)) and per-client talkgroup choice ([#53](https://github.com/ilazim/DSDWeb/issues/53)) | — | — | Combined work has browser replay and unit-test evidence; [#94](https://github.com/ilazim/DSDWeb/pull/94) is open against `multi-decoder` |
| TURN relay, Android clients, headless receiver host, offline installation | — | — | Later work; the existing input bridge is separate from the planned headless host |

## Progress from the start

| Original phase | Status |
| --- | --- |
| 0–1. Feasibility, toolchain, CI and licensing | Wasm decode, RTL-SDR access and audio playback demonstrated; the repository, pinned builds and CI are in place. See the [engine](spikes/engine/RESULTS.md), [audio](spikes/deps/RESULTS.md) and [performance](spikes/perf/RESULTS.md) spike results. |
| 2–4. Engine, inputs and decoder console | The worker API, five input paths, console, audio, recording, trunking and list editors are available. Batch replay and dedicated RTL-SDR bandwidth and squelch controls are not exposed. |
| 5–6. Accounts, sync and local keys | Local data, key management and encrypted key-file transfer are available. Email sign-in and sync are implemented, with hosted sign-in enabled only on preview. Google/GitHub sign-in and full radio/system profile management are not exposed in the app. |
| 7. Hardening | Fixture tests and short on-air P25 Phase 1 and DMR runs are done. [Ten-minute live runs](https://github.com/ilazim/DSDWeb/issues/37), P25 in-span voice follow, hours-long reliability checks, opt-in crash reporting and broader platform validation remain open. |
| Original release plan | Production and preview deploy as static assets through CI. The [guide](docs/guide/README.md), [Wiki](https://github.com/ilazim/DSDWeb/wiki), license and notices are public. Offline installation and startup are still pending. |

The production URL was verified with a P25 replay fixture in Chrome and Edge. The preview has hosted
fixture coverage for joining as a Listener, receiving replayed calls and being disconnected on revocation;
the LAN flow also has a same-machine HTTPS bridge smoke test. Remaining
[preview acceptance](docs/remote-access.md#milestones) includes two-device offline LAN, physical RF,
a public-IP host, real phones, multiple radios and the full permission matrix. The Android client is
planned in Capacitor first, followed by a headless Linux host and a native Kotlin client.

## Screenshots

The production **Monitor** view in Graphite after replaying a P25 Phase 1 I/Q fixture from dsd-neo:

![Production Monitor in Graphite after replaying a P25 Phase 1 test recording](docs/screenshots/monitor-graphite.jpg)

The same fixture in the other new dark themes:

| Steel | Phosphor |
| --- | --- |
| ![Monitor in the Steel theme](docs/screenshots/monitor-steel.jpg) | ![Monitor in the Phosphor theme](docs/screenshots/monitor-phosphor.jpg) |

| Warm night | High contrast |
| --- | --- |
| ![Monitor in the Warm night theme](docs/screenshots/monitor-warm-night.jpg) | ![Monitor in the High contrast theme](docs/screenshots/monitor-high-contrast.jpg) |

| Light | Amber | Red |
| --- | --- | --- |
| ![Light theme](docs/screenshots/monitor-light.png) | ![Amber theme](docs/screenshots/monitor-amber.png) | ![Red theme](docs/screenshots/monitor-red.png) |

Use the theme picker in the top bar or choose **System** to follow your operating system. **Graphite**
is the default for System dark. See also [Dark (classic)](docs/screenshots/monitor-dark.png),
OLED dark and OLED red.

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

Run `corepack pnpm --filter @dsdweb/web dev` for the app. Both Vite dev and preview set COOP and COEP.
The Node CLI and browser ES module are under `packages/engine/dist/{node,browser}/`, with a `.wasm` next to
each JavaScript entry point. See [AGENTS.md](AGENTS.md) for patch maintenance and shared-machine job scheduling.

## License

DSDWeb is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)). See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for upstream attributions and licensing caveats.

Receiving and decoding radio traffic is regulated differently in each country. Check your local laws.
