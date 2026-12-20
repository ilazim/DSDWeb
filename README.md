# DSDWeb

[![Production: dsdweb.inteser.xyz](https://img.shields.io/badge/Production-dsdweb.inteser.xyz-brightgreen)](https://dsdweb.inteser.xyz/)
[![Preview: dsdweb-preview.lazim99.workers.dev](https://img.shields.io/badge/Preview-dsdweb--preview.lazim99.workers.dev-blue)](https://dsdweb-preview.lazim99.workers.dev/)
[![CI (main)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=main&label=CI%20(main))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Amain)
[![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE)

Decode digital radio voice in your browser with [dsd-neo](https://github.com/arancormonk/dsd-neo),
running in WebAssembly on your device. Use an RTL-SDR over WebUSB, a microphone or line-in
(including virtual audio cables), a WAV or I/Q file, or a network stream through the local bridge.
Decryption keys stay on your device. Recordings stay in your browser until you export them or share
them with permitted clients.

## Try DSDWeb

Open [DSDWeb](https://dsdweb.inteser.xyz/) in desktop Chrome or Edge on Windows 10/11. For a first
decode, pick **WAV file** or **I/Q replay** in **Monitor** and follow the
[quick start](docs/guide/QUICK_START.md). The [user guide](docs/guide/README.md) and
[Wiki](https://github.com/ilazim/DSDWeb/wiki) cover live inputs, trunking and recordings.

Local decoding and receiver sharing work without an account. Optional account sign-in and sync
depend on the [deployment settings](apps/web/DEPLOY.md). The separate
[preview site](https://dsdweb-preview.lazim99.workers.dev/) is used for live release testing.

### Connect with one invite

1. Start a decode on the host and open **Share**. For **Invite link or key**, register the receiver
   in the browser profile that will host it. For **LAN without internet**, connect the
   [local HTTPS pairing bridge](bridge/README.md#one-step-lan-invites), which can also serve the app.
2. Turn on sharing and create an invite. The recipient opens the link, scans the QR code, or pastes
   the invite key in **Remote**. Pairing is automatic, with no account or separate host approval.

Both modes pin the host public key and use direct WebRTC for radio data. The host enforces roles,
revocation and control locks. Internet invitations use STUN and also work when both devices are on
the same network with internet access. Networks that require a relay may not connect
([#116](https://github.com/ilazim/DSDWeb/issues/116)).

Configure the first source in **Monitor** and use **Share → Add receiver** for another source.
The browser host needs an open tab; Wake Lock helps keep a visible host awake on supported browsers.
See [remote access and verification](docs/remote-access.md) and the
[remote package](packages/remote/README.md).

## What works

| Feature | Details |
| --- | --- |
| WebAssembly decoder presets: P25 Phase 1/2, DMR, NXDN, D-STAR, YSF, dPMR, M17, EDACS, ProVoice and TETRA | Recorded-fixture and browser replay coverage; TETRA requires I/Q |
| RTL-SDR, microphone/line-in, WAV, I/Q and network bridge inputs | The [local bridge](bridge/README.md) accepts rtl_tcp and SDR++ audio and supports rigctl |
| Monitor, signal plots and position map | Includes call and event logs, signal quality, and exact system names such as DMR Tier III · Capacity Max |
| Audio playback, local WAV recordings, channel maps and talkgroup lists | Browser-local storage and dsd-neo CSV import/export for lists |
| Heard tab and themes | Heard shows systems, talkgroups and radio IDs; Graphite is the default for System dark |
| Optional email sign-in and sync | When enabled, sync covers channel maps, talkgroup lists and the theme preference |
| In-band trunk following and simultaneous voice lanes | Live DMR validated for simultaneous lanes and per-listener talkgroup choice ([#34](https://github.com/ilazim/DSDWeb/issues/34), [#53](https://github.com/ilazim/DSDWeb/issues/53)); P25 in-span voice follow still needs on-air validation |
| Receiver sharing on LAN and internet | Phone and computer LAN pairing verified; desktop and mobile Remote views support role-scoped audio, live data and plots, event history, alerts, recordings and bandwidth modes |
| Host controls | Role-scoped receiver controls and radio names, revocation, audit, control lock, persistent bans, health dashboard and Wake Lock |
| RTL-SDR recovery after a USB fault | Retries on the same authorized dongle when it has an unambiguous serial number |

## Progress from the start

| Original phase | Status |
| --- | --- |
| 0–1. Feasibility, toolchain, CI and licensing | Wasm decode, RTL-SDR access and audio playback demonstrated; the repository, pinned builds and CI are in place. See the [engine](spikes/engine/RESULTS.md), [audio](spikes/deps/RESULTS.md) and [performance](spikes/perf/RESULTS.md) spike results. |
| 2–4. Engine, inputs and decoder console | The worker API, five input paths, console, audio, recording, trunking and list editors are available. Batch replay and dedicated RTL-SDR bandwidth and squelch controls are not exposed. |
| 5–6. Accounts, sync and local keys | Local data, key management and encrypted key-file transfer are available. Email sign-in and sync are optional. Google/GitHub sign-in and full radio/system profile management are not exposed in the app. |
| 7. Hardening | Fixture tests and short on-air P25 Phase 1 and DMR runs are done. [Ten-minute live runs](https://github.com/ilazim/DSDWeb/issues/37), P25 in-span voice follow, hours-long reliability checks, opt-in crash reporting and broader platform validation remain open. |
| Original release plan | Production and preview deploy as static assets through CI. The [guide](docs/guide/README.md), [Wiki](https://github.com/ilazim/DSDWeb/wiki), license and notices are public. Offline installation and startup are still pending. |

The production URL was verified with a P25 replay fixture in Chrome and Edge. Account-free sharing
has fixture coverage for joining as a Listener, receiving replayed calls and revoking access. Two-radio
validation, wider browser coverage, TURN relay and offline installation remain future work. The Android
client is planned in Capacitor first, followed by a headless Linux host and a native Kotlin client.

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
