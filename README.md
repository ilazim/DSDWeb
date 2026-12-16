# DSDWeb — production branch (`main`)

[![CI (main)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=main&label=CI%20(main))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Amain) [![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE) [![Production](https://img.shields.io/badge/Production-dsdweb.lazim99.workers.dev-brightgreen)](https://dsdweb.lazim99.workers.dev)

DSDWeb is a browser-based digital voice decoder. The [dsd-neo](https://github.com/arancormonk/dsd-neo)
decoder runs in WebAssembly on your device. Listen with an RTL-SDR over WebUSB, a microphone or line-in
(including virtual audio cables), a WAV or I/Q file, or a network stream through the local bridge.
An account isn't needed. Decryption keys and recordings stay in this browser unless you export them.

## Try DSDWeb

Open the [production site](https://dsdweb.lazim99.workers.dev) in desktop Chrome or Edge on Windows 10/11.
For a first decode, pick **WAV file** or **I/Q replay** in **Monitor** and follow the
[quick start](docs/guide/QUICK_START.md). See the [user guide](docs/guide/README.md) or the
[Wiki](https://github.com/ilazim/DSDWeb/wiki) for help with live inputs, trunking and recordings.

Receiver sharing is being developed on `remote-access`. See the
[preview README](https://github.com/ilazim/DSDWeb/blob/remote-access/README.md) and the
[preview site](https://dsdweb-preview.lazim99.workers.dev). **Status snapshot: 16 December 2026.**

## What works, by branch

**✓** available on the site · **◐** partially available · **—** unavailable on the site.
Test coverage and remaining validation are listed separately.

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
| Hosted email sign-in and sync | — | ✓ | The code is on both branches. On preview, email delivery has limits; channel maps, talkgroup lists and theme preference can sync. |
| Shared receiver with LAN pairing and no account | — | ✓ | **Share** and **Remote** tabs; Chrome/Edge replay tests passed. Two-machine live radio test pending. |
| Internet sharing with per-member signaling | — | ◐ | Hosted preview Chrome fixture flow verified: a registered receiver and invite let a Listener join with no tuning or event-history access and receive a replayed system/call, and the owner then revoked the Listener and cut its connection. Internet invites now also carry the pinned host key ([#68](https://github.com/ilazim/DSDWeb/pull/68)). Real RF on two machines (LAN/public IP), real-phone/browser acceptance (a local Firefox Listener test is covered), multi-radio and the full permission matrix are still pending |
| Remote roles, revocation, audit, control lock and persistent bans | — | ✓ | Host-enforced access; browser replay and hosted access-control checks passed, including revoking the hosted fixture Listener above. Bans persist on the host profile for LAN devices and internet accounts ([#78](https://github.com/ilazim/DSDWeb/pull/78)) |
| Remote live data/audio, event history, client recording, alerts and bandwidth modes | — | ✓ | Tested with browser replays; availability depends on the role. Alerts include radio IDs and text keywords ([#71](https://github.com/ilazim/DSDWeb/pull/71)); bandwidth modes include Text only, with per-mode bitrate caps ([#72](https://github.com/ilazim/DSDWeb/pull/72)) |
| Remote waterfall, constellation and eye plots ([#74](https://github.com/ilazim/DSDWeb/pull/74)) | — | ✓ | Available to permitted clients on the preview site; local Monitor plots are separate |
| Listener delay | — | ✓ | Configurable per role; exercised in browser tests |
| Multiple shared receivers, host dashboard, receiver health and Wake Lock ([#65](https://github.com/ilazim/DSDWeb/pull/65)) | — | ✓ | Deployed to preview. Two replay sources tested; two-radio validation pending. |
| Browsing, playing and downloading recordings from the host ([#76](https://github.com/ilazim/DSDWeb/pull/76)) | — | ✓ | Role-scoped on preview, including WAV download; permission-gated local client recording is also available there |
| Simultaneous voice decoders in one tuner span ([#34](https://github.com/ilazim/DSDWeb/issues/34)) and per-client talkgroup choice ([#53](https://github.com/ilazim/DSDWeb/issues/53)) | — | — | In development; planned to ship together |
| Configured STUN/TURN, Android clients, headless receiver host, offline installation | — | — | Later work; the existing input bridge is separate from the planned headless host |

## Progress from the start

| Original phase | Status |
| --- | --- |
| 0–1. Feasibility, toolchain, CI and licensing | Wasm decode, RTL-SDR access and audio playback demonstrated; the repository, pinned builds and CI are in place. See the [engine](spikes/engine/RESULTS.md), [audio](spikes/deps/RESULTS.md) and [performance](spikes/perf/RESULTS.md) spike results. |
| 2–4. Engine, inputs and decoder console | The worker API, five input paths, console, audio, recording, trunking and list editors are available. Batch replay and dedicated RTL-SDR bandwidth and squelch controls are not exposed. |
| 5–6. Accounts, sync and local keys | Local data, key management and encrypted key-file transfer are available. Email sign-in and sync are implemented, with hosted sign-in enabled only on preview. Google/GitHub sign-in and full radio/system profile management are not exposed in the app. |
| 7. Hardening | Fixture tests and short on-air P25 Phase 1 and DMR runs are done. [Ten-minute live runs](https://github.com/ilazim/DSDWeb/issues/37), P25 in-span voice follow, hours-long reliability checks, opt-in crash reporting and broader platform validation remain open. |
| Original release plan | Production and preview deploy as static assets through CI. The [guide](docs/guide/README.md), [Wiki](https://github.com/ilazim/DSDWeb/wiki), license and notices are public. Offline installation and startup are still pending. |

Next for remote access: finish the remaining web features and [preview acceptance](docs/remote-access.md#milestones)
on a real LAN, then with a public-IP host. Complete simultaneous in-span voice decoding and the per-client
talkgroup picker together before promoting remote access to production. TURN is planned for public remote access.
The Android client is planned in Capacitor first, followed by a headless Linux host and a native Kotlin client.

## Screenshots

![Production Monitor in Graphite after replaying a P25 Phase 1 test recording](docs/screenshots/monitor-graphite.jpg)

| Steel | Phosphor |
| --- | --- |
| ![Monitor in the Steel theme](docs/screenshots/monitor-steel.jpg) | ![Monitor in the Phosphor theme](docs/screenshots/monitor-phosphor.jpg) |

| Warm night | High contrast |
| --- | --- |
| ![Monitor in the Warm night theme](docs/screenshots/monitor-warm-night.jpg) | ![Monitor in the High contrast theme](docs/screenshots/monitor-high-contrast.jpg) |

| Light | Amber | Red |
| --- | --- | --- |
| ![Light theme](docs/screenshots/monitor-light.png) | ![Amber theme](docs/screenshots/monitor-amber.png) | ![Red theme](docs/screenshots/monitor-red.png) |

The new dark-theme screenshots were captured from production with the same P25 Phase 1 I/Q replay from the dsd-neo fixtures. Pick a color theme in the top bar,
or choose System to follow the operating system's light or dark setting. Dark themes include Graphite (the default
for System dark), Steel, Phosphor, Warm night, High contrast, Dark (classic), OLED dark and OLED red.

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
