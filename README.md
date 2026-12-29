<a id="dsdweb--browser-based-digital-voice-decoder-p25-dmr-nxdn-d-star-ysf-m17-tetra"></a>

# DSDWeb — Digital voice decoder for the browser

![DSDWeb banner: the Eye D logo and DSDWeb wordmark with the tagline Browser-based digital voice decoder](docs/images/dsdweb-banner.svg)

**[Open DSDWeb](https://dsdweb.inteser.xyz/)** · **[Documentation](https://dsdweb.inteser.xyz/docs/)** · [Wiki](https://github.com/ilazim/DSDWeb/wiki) · [Hosted preview](https://dsdweb-preview.lazim99.workers.dev/) · [Android preview APK](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.5.0-preview)

DSDWeb receives digital radio voice: it runs the [dsd-neo decoder](https://github.com/arancormonk/dsd-neo) on your device in WebAssembly. Watch system activity, listen to decoded calls, and follow compatible trunked systems. Run the decoder in a desktop browser or join an invited receiver from a browser or the native Android preview. The separate [headless receiver prerelease](docs/guide/HEADLESS_RECEIVER.md) is available for Windows and Linux x64. **Strictly for testing purposes. Functionality is not guaranteed.**

## Try DSDWeb

1. Open the [production app](https://dsdweb.inteser.xyz/) in **desktop Chrome or Edge**. Windows 10/11 is the primary target. No account or radio hardware is needed for replay.
2. Save the public P25 Phase 1 [I/Q data file](https://raw.githubusercontent.com/arancormonk/dsd-neo/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/tests/fixtures/iq/p25p1_c4fm_vc.iq) and its [JSON sidecar](https://raw.githubusercontent.com/arancormonk/dsd-neo/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/tests/fixtures/iq/p25p1_c4fm_vc.iq.json).
3. In **Monitor → Source** choose **I/Q replay**. Load both files, choose **P25 Phase 1** under **Decode → Mode**, and select **Start decode**. Look for the voice call in **Calls** or **Event log**.

Have a WAV of the original digital signal? Choose **WAV file** instead. For browser requirements and alternate fixtures, see [Getting Started](https://github.com/ilazim/DSDWeb/wiki/Getting-Started).

## What works

| | |
| --- | --- |
| **Inputs** | WAV, I/Q replay, RTL-SDR over WebUSB, microphone/line-in (including virtual audio cables), and a [local network bridge](bridge/README.md) for rtl_tcp I/Q or SDR++ discriminator audio. |
| **Decode presets** | Auto, P25 Phase 1/2, DMR, NXDN48/96, D-STAR, YSF, dPMR, M17, EDACS, ProVoice and TETRA (requires I/Q). Preset availability does not imply trunk following or live verification for every protocol. |
| **Monitor and logs** | Live calls, system and signal quality, spectrum, waterfall, constellation, eye diagram, event log and position map, with an off-by-default **Hide DC spike** display option for the spectrum and waterfall ([#151](https://github.com/ilazim/DSDWeb/pull/151)). Save decoded calls as local WAVs, with batch deletion of saved recordings ([#154](https://github.com/ilazim/DSDWeb/pull/154)); use **Heard** on production to browse systems, talkgroups and radio IDs and export an Excel workbook. |
| **Trunk following** | Configure channel maps and talkgroup lists in the app or use dsd-neo CSV. Compatible RTL-SDR modes offer fixed-span **Simultaneous trunking**. Fixed-span DMR has on-air evidence; live P25 in-span voice following remains unverified. |
| **Platforms** | Desktop Chrome/Edge for local decode and hosting. Mobile web and the **0.5.0** Android debug prerelease (Android 8+) listen to a running receiver. The [headless receiver prerelease](docs/guide/HEADLESS_RECEIVER.md#choose-a-build) is a separate testing option on Windows and Linux x64. |

## Share a receiver with one invite

A desktop host starts a decode, opens **Share**, enables **Share this receiver**, and creates a role-bound invite. The recipient opens its link, scans its QR code, or pastes its key into **Remote**. Neither device needs an account. Keep the host tab open and awake.

- **Internet:** register the receiver for hosted signaling. Production uses direct WebRTC with STUN and has no TURN relay. Restrictive NAT or CGNAT can still prevent a direct connection.
- **LAN:** connect the [local HTTPS pairing bridge](bridge/README.md#one-step-lan-invites). It can serve the built app offline. Both devices must trust its HTTPS certificate and be able to reach each other locally.
- **Both routes:** create one invite after both routes are ready. It tries LAN first. Without internet, open the bridge-served app and paste the same key.

See the [sharing guide](docs/guide/RECEIVER_SHARING.md) for Owner-only phone issuance on a browser host, saved access and revocation. Operators of a [headless receiver](docs/guide/HEADLESS_RECEIVER.md#set-up-lan-and-play-a-first-call) issue a single-device view or clear-audio grant from a local shell.

<a id="verification-and-limits"></a>

## Production, preview and local data

Use [production](https://dsdweb.inteser.xyz/) (`main`) for normal operation. It includes Heard and workbook export, the expanded themes, in-app group list creation, the redesigned mobile Remote view and unified receiver invites, with issuance enabled on production ([#150](https://github.com/ilazim/DSDWeb/pull/150)). Production sign-in is disabled and production has no TURN relay. The [hosted preview](https://dsdweb-preview.lazim99.workers.dev/) (`remote-access`) also enables unified invites and adds optional email sign-in and limited TURN support for approved receivers. Routed/off-site browser relay acceptance is still open. See [release status and verification](https://github.com/ilazim/DSDWeb/wiki/Status-and-Roadmap).

The app works without sign-in. Where enabled, account sync covers channel maps, talkgroup lists and theme preference. Keys and WAV recordings never sync to an account; recordings can be downloaded or shared with permitted clients. See [Accounts, Keys and Privacy](https://github.com/ilazim/DSDWeb/wiki/Accounts-Keys-and-Privacy).

## Screenshots

Captured from the current public production site ([dsdweb.inteser.xyz](https://dsdweb.inteser.xyz/)) on 22 December 2026 using public P25 I/Q replay fixtures and clean synthetic list data. Desktop views are 1440 × 900; phone-width views are 390 × 844. The Android view is the public 0.3.0 debug preview APK in a clean Android 15 emulator. Select a screenshot to open the full-size PNG.

<details>
<summary>Desktop web</summary>

**Monitor (Graphite)** — P25 Phase 1 I/Q replay in progress: system readout, spectrum, waterfall, decoder panels, calls and event log.

[![DSDWeb Monitor in Graphite during P25 Phase 1 I/Q replay](docs/screenshots/gallery/web-monitor-graphite.png)](docs/screenshots/gallery/web-monitor-graphite.png)

**Heard** — the same public P25 replay after completion: system details, talkgroup 1, radio ID 1 and Excel export.

[![DSDWeb Heard page showing P25p1 system, TG 1 and radio ID 1 after replay](docs/screenshots/gallery/web-heard.png)](docs/screenshots/gallery/web-heard.png)

**Channel maps** — a clean synthetic `demo-channels.csv` map with three in-span DEMO channels, frequencies and modes.

[![DSDWeb Channel maps page showing three synthetic in-span DEMO channels](docs/screenshots/gallery/web-channel-maps.png)](docs/screenshots/gallery/web-channel-maps.png)

#### Theme gallery

The desktop **Monitor** in Graphite after replaying a P25 Phase 1 control-channel fixture from dsd-neo:

![DSDWeb Monitor in Graphite showing a P25 Phase 1 system readout, spectrum, and waterfall after I/Q replay](docs/screenshots/monitor-graphite.jpg)

The same control-channel replay in other dark themes:

| Steel | Phosphor |
| --- | --- |
| ![Steel theme showing the P25 system readout and spectrum](docs/screenshots/monitor-steel.jpg) | ![Phosphor theme showing the P25 spectrum and constellation](docs/screenshots/monitor-phosphor.jpg) |

| Warm night | High contrast |
| --- | --- |
| ![Warm night theme showing the P25 control-channel waterfall and decoder panels](docs/screenshots/monitor-warm-night.jpg) | ![High contrast theme showing the P25 spectrum and decoder panels](docs/screenshots/monitor-high-contrast.jpg) |

Monitor after a P25 voice replay:

| Light | Amber | Red |
| --- | --- | --- |
| ![Light theme showing a decoded P25 call and its event log](docs/screenshots/monitor-light.png) | ![Amber theme showing the P25 call table and signal plots](docs/screenshots/monitor-amber.png) | ![Red theme showing the P25 waterfall and call details](docs/screenshots/monitor-red.png) |

Use the theme picker in the top bar or choose **System** to follow your operating system. **Graphite**
is the default for System dark. Other choices include [the classic dark Monitor theme](docs/screenshots/monitor-dark.png),
OLED dark and OLED red.

</details>

<details>
<summary>Mobile web</summary>

Phone-width production Remote client in Graphite, using an Android Chrome user agent.

**Connect** — account-free invite entry before pairing.

[![Mobile web Remote client Connect screen with invite field](docs/screenshots/gallery/mobile-remote-connect.png)](docs/screenshots/gallery/mobile-remote-connect.png)

**Live** — connected as Operator during the public replay: receiver status, frequency, system readout and current call.

[![Mobile web Remote client Live screen showing receiver status and a current P25 call](docs/screenshots/gallery/mobile-remote-live.png)](docs/screenshots/gallery/mobile-remote-live.png)

**Signal** — remote spectrum from the host decoder, with plot selector and SNR readout.

[![Mobile web Remote client Signal screen showing the live spectrum plot](docs/screenshots/gallery/mobile-remote-signal.png)](docs/screenshots/gallery/mobile-remote-signal.png)

</details>

<details>
<summary>Android</summary>

**Connect** — the public [0.3.0 debug preview release](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.3.0-preview) on a clean Android 15 emulator: Theme action, no saved receivers, invite entry and Start listening. Live and Signal screens require a paired receiver.

<a href="docs/screenshots/gallery/android-remote-connect.png"><img src="docs/screenshots/gallery/android-remote-connect.png" width="320" alt="Android app Connect screen with Theme action, empty saved authorisations, invite field and Start listening button"></a>

</details>

## Help and contributing

- Read the [Wiki](https://github.com/ilazim/DSDWeb/wiki) for receiver setup, Monitor, trunking, mobile and troubleshooting. The [repository operating guide](docs/guide/README.md) is the reference for controls and settings.
- For support or bugs, check [Troubleshooting](https://github.com/ilazim/DSDWeb/wiki/Troubleshooting) and open a [GitHub issue](https://github.com/ilazim/DSDWeb/issues). Include the app, browser, input, mode and visible error; keep invitations, tokens, keys and private radio traffic out of the report.

## Build and test

Use Node 24 with Corepack, Git, CMake, Ninja and the [pinned Emscripten SDK](tools/emsdk-version). See [AGENTS.md](AGENTS.md) for the engine patch workflow and shared Windows workstation setup. On Windows, initialize the portable toolchain with `powershell -NoProfile -ExecutionPolicy Bypass -File tools\setup-toolchain.ps1`, then run `Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1` in your shell. On Linux, activate the pinned SDK, set `EMSDK` to its directory and run `corepack pnpm exec playwright install --with-deps chromium msedge` after dependency installation and before the browser tests.

```sh
git submodule update --init --recursive
corepack pnpm install --frozen-lockfile
corepack pnpm build:engine
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:e2e
```

Use `corepack pnpm --filter @dsdweb/web dev` for development. For self-hosting the web app, isolation headers and the Docker option, see [Deployment and hosting](apps/web/DEPLOY.md#docker). For the headless receiver's runtime and source build, see [Choose a build](docs/guide/HEADLESS_RECEIVER.md#choose-a-build).

## Acknowledgements

- **Decoder and lineage:** [dsd-neo](https://github.com/arancormonk/dsd-neo) (GPL-3.0-or-later project code), descended from [DSD-FME](https://github.com/lwvmobile/dsd-fme/blob/audio_work/COPYRIGHT) and [DSD](https://github.com/szechyjs/dsd/blob/master/COPYRIGHT) (mixed upstream file notices). Voice and signal components include [mbelib-neo](https://github.com/arancormonk/mbelib-neo) and [pffft-neo](https://github.com/arancormonk/pffft-neo) (GPL-2.0-or-later project contributions; inherited notices apply), [Codec2](https://github.com/drowe67/codec2) (LGPL-2.1 with component notices), [libsndfile](https://github.com/libsndfile/libsndfile) (LGPL-2.1-or-later), and [TETRA_crypto](https://github.com/MidnightBlueLabs/TETRA_crypto) (Apache-2.0). [Emscripten](https://github.com/emscripten-core/emscripten/blob/7.0.5/LICENSE) (MIT or NCSA) builds the WebAssembly decoder.
- **Web app:** [WebRTLSDR](https://github.com/jtarrio/webrtlsdr) and [xlsx-format](https://github.com/sebastian-software/xlsx-format) (Apache-2.0); [React](https://react.dev/), [Zustand](https://github.com/pmndrs/zustand), [Radix Primitives](https://github.com/radix-ui/primitives), [Zod](https://zod.dev/), [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator), and [Supabase JS](https://github.com/supabase/supabase-js) (MIT); [idb](https://github.com/jakearchibald/idb) (ISC); [Cascadia Mono](https://github.com/microsoft/cascadia-code) via [Fontsource](https://fontsource.org/fonts/cascadia-mono) (OFL-1.1).
- **Build, testing and bridge:** [Vite](https://vite.dev/), [Tailwind CSS](https://tailwindcss.com/), [Marked](https://marked.js.org/), and [Vitest](https://vitest.dev/) (MIT); [TypeScript](https://www.typescriptlang.org/) and [Playwright](https://playwright.dev/) (Apache-2.0); [Go](https://go.dev/) (BSD-3-Clause) and [Gorilla WebSocket](https://github.com/gorilla/websocket) (BSD-2-Clause).

See [Third-party notices](THIRD_PARTY_NOTICES.md) for exact native revisions, upstream credits, component-specific terms and open licensing questions, and [Credits and Dependencies](https://github.com/ilazim/DSDWeb/wiki/Credits-and-Dependencies) for the web tooling and Android prerelease credits.

## License

DSDWeb's own code is [GNU GPL v3.0 or later](LICENSE). Receiving, recording and sharing radio traffic are regulated differently in each country; check your local laws.
