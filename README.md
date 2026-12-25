# DSDWeb — Browser-based digital voice decoder (P25, DMR, NXDN, D-STAR, YSF, M17, TETRA)

![DSDWeb banner: the Eye D logo and DSDWeb wordmark with the tagline Browser-based digital voice decoder](docs/images/dsdweb-banner.svg)

[![Production: dsdweb.inteser.xyz](https://img.shields.io/badge/Production-dsdweb.inteser.xyz-brightgreen)](https://dsdweb.inteser.xyz/)
[![Preview: dsdweb-preview.lazim99.workers.dev](https://img.shields.io/badge/Preview-dsdweb--preview.lazim99.workers.dev-blue)](https://dsdweb-preview.lazim99.workers.dev/)
[![CI (main)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=main&label=CI%20(main))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Amain)
[![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE)

DSDWeb is a digital voice decoder for P25 Phase 1 and 2, DMR and other radio protocols. It runs
the [dsd-neo decoder](https://github.com/arancormonk/dsd-neo) in WebAssembly on your device. Listen
live with an RTL-SDR over WebUSB, microphone or line-in (including virtual audio cables), or the
local network bridge. Replay a WAV or I/Q recording to try it without radio hardware.

## Try DSDWeb

**[Open DSDWeb in desktop Chrome or Edge](https://dsdweb.inteser.xyz/)**. Windows 10/11 is the primary
target. In **Monitor → Source**, choose **WAV file** or **I/Q replay**, select your files, and click
**Start decode**. No account is required. Don't have a recording?
[Replay the P25 sample for your first decode](https://github.com/ilazim/DSDWeb/wiki/Getting-Started#your-first-decode-iq-replay).

Start at the [DSDWeb Wiki](https://github.com/ilazim/DSDWeb/wiki) for setup, sharing and
troubleshooting, or use the [operating guide](docs/guide/README.md) for detailed controls and settings.
The separate [preview site](https://dsdweb-preview.lazim99.workers.dev/) is for release testing.

## Share a receiver with one invite

Start a decode in **Monitor**, open **Share**, and turn on **Share this receiver**. Choose a role
when you create an invite. The recipient opens its link, scans the QR code, or pastes the key in
**Remote → Connect with an invite**. Desktop and mobile browsers have a Remote view; on phones and
tablets it opens in the Remote client with **Live** first, showing only tabs allowed by the role and
bandwidth mode. Decoding runs on the desktop host. Neither person needs an account or a separate
approval step.

- **Internet:** choose **Invite link or key** and register the receiver once in the browser profile
  that will host it. The hosted Supabase backend exchanges connection details, and WebRTC uses STUN to find
  a direct route for audio and radio data. Across different networks, **plan for at least one peer
  to have a publicly reachable IP address**. That doesn't guarantee a connection. If neither peer
  is reachable, such as behind restrictive NAT or carrier-grade NAT, sharing isn't reliable.
  TURN relay support (coturn) has not shipped to production.
  See the [direct-connection limitation](https://github.com/ilazim/DSDWeb/issues/116).
- **Offline LAN:** choose **LAN without internet**. Run the
  [local HTTPS pairing bridge](bridge/README.md#one-step-lan-invites) with a certificate both devices
  trust and serve the built app from it so both browsers can load the app locally. No public IP is needed.

Keep the host tab open and awake. See the [receiver sharing walkthrough](https://github.com/ilazim/DSDWeb/wiki/Sharing-a-Receiver)
for pairing, roles and revocation, and the [remote access architecture](docs/remote-access.md#how-it-works)
for the transport and permissions.

## What works

| Feature | Details |
| --- | --- |
| Decoder presets | Auto, P25 Phase 1/2, DMR, NXDN48/96, D-STAR, YSF, dPMR, M17, EDACS, ProVoice and TETRA (I/Q only) |
| RTL-SDR, microphone/line-in, WAV, I/Q and network bridge inputs | The [local bridge](bridge/README.md) accepts rtl_tcp and SDR++ audio and supports rigctl |
| Desktop Monitor and [Heard](docs/guide/HEARD.md) | A responsive console with spectrum and waterfall plots, signal quality, calls, event logs and a position map; Heard lists systems, talkgroups and radio IDs and exports the heard data to an Excel workbook |
| Audio, recordings and lists | Play decoded audio, save calls as WAV in the browser, and create channel maps and talkgroup lists in the app or import and export them as dsd-neo CSV |
| [Trunk following](docs/guide/TRUNKING_AND_LISTS.md) | In-band follow and opt-in **Simultaneous trunking** with compatible RTL-SDR modes |
| Receiver sharing | Account-free internet and offline LAN invites; roles govern access to audio, live data and plots, history, recordings and receiver controls. Remote also has alerts and bandwidth modes |
| Host controls | Manage access, bans, radio names, control locks, audit and receiver health. Use **Share → Receivers → Add receiver** for another source. Wake Lock helps keep a visible host awake on supported browsers |
| RTL-SDR recovery after a USB fault | Retries on the same authorized dongle when it can be identified by an unambiguous serial number |
| Optional account sync | Where enabled, email sign-in can sync channel maps, talkgroup lists and the theme preference. [Account settings](apps/web/DEPLOY.md#cloudflare-workers-current-host) are independent of sharing |

Decryption keys stay on your device. Recordings stay in the browser unless you export them or
share them with permitted clients. See [what stays on the device](https://github.com/ilazim/DSDWeb/wiki/Accounts-Keys-and-Privacy).

## Verification and limits

[The production release](https://github.com/ilazim/DSDWeb/pull/122) includes receiver sharing
alongside the Heard tab, themes and responsive desktop layout. Phone and computer LAN pairing
was verified before release. Live fixed-span DMR QA verified that control decoding continued
alongside voice payload at an unchanged tuner center
([#34](https://github.com/ilazim/DSDWeb/issues/34)) and that two account-free listeners with
disjoint one-talkgroup roles heard only their own host-confirmed clear calls
([#53](https://github.com/ilazim/DSDWeb/issues/53)). Overlapping calls on distinct carriers and
listener reconnect were verified separately with synthetic replay, not as on-air overlap. Live P25
in-span voice following has yet to be verified. See the
[Wiki verification and known limits](https://github.com/ilazim/DSDWeb/wiki/Status-and-Roadmap).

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

To self-host a copy instead of using the hosted sites, build the root `Dockerfile`: it builds the
decoder and the site, then serves them with Caddy on port 3000 (`PORT` to change it) with the
cross-origin isolation headers the decoder needs. It clones `main` with its submodules, so change
the clone line for a fork or another branch. See [Docker deployment](apps/web/DEPLOY.md#docker).
The hosted production and preview sites are deployed separately by CI.

Run `corepack pnpm --filter @dsdweb/web dev` for the app. Both Vite dev and preview set COOP and COEP.
The Node CLI and browser ES module are under `packages/engine/dist/{node,browser}/`, with a `.wasm` next to
each JavaScript entry point. See [AGENTS.md](AGENTS.md) for patch maintenance and shared-machine job scheduling.

## Acknowledgements

DSDWeb builds on [dsd-neo](https://github.com/arancormonk/dsd-neo) for decoding and replay fixtures,
[mbelib-neo](https://github.com/arancormonk/mbelib-neo) and [Codec2](https://github.com/drowe67/codec2)
for digital voice, and [WebRTLSDR](https://github.com/jtarrio/webrtlsdr) for browser USB support.
See the [third-party notices](THIRD_PARTY_NOTICES.md) for more upstream credits and licensing details.

## License

DSDWeb is licensed under the [GNU General Public License v3.0 or later](LICENSE).

Receiving and decoding radio traffic is regulated differently in each country. Check your local laws.
