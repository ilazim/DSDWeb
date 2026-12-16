# DSDWeb — preview branch (`remote-access`)

[![CI (remote-access)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=remote-access&label=CI%20(remote-access))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Aremote-access) [![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE) [![Preview](https://img.shields.io/badge/Preview-dsdweb--preview.lazim99.workers.dev-brightgreen)](https://dsdweb-preview.lazim99.workers.dev)

DSDWeb is a browser-based digital voice decoder. The
[dsd-neo](https://github.com/arancormonk/dsd-neo) decoder is compiled to WebAssembly and runs in the
browser on signals from an RTL-SDR, microphone or virtual audio cable, a WAV or I/Q file, or a
network stream through a small local bridge. The app works without an account and keeps its data in
the browser; optional account sync covers channel maps and talkgroup lists. Decryption keys and
recordings stay on the device.

This README is for the **`remote-access` preview branch**. Production follows `main` — see the
[production README](https://github.com/ilazim/DSDWeb/blob/main/README.md). Snapshot:
**16 December 2026**, including the [#65](https://github.com/ilazim/DSDWeb/pull/65) deployment and the
hosted preview additions below ([#68](https://github.com/ilazim/DSDWeb/pull/68),
[#71](https://github.com/ilazim/DSDWeb/pull/71), [#72](https://github.com/ilazim/DSDWeb/pull/72),
[#74](https://github.com/ilazim/DSDWeb/pull/74), [#76](https://github.com/ilazim/DSDWeb/pull/76),
[#78](https://github.com/ilazim/DSDWeb/pull/78), [#80](https://github.com/ilazim/DSDWeb/pull/80)).

## Try the preview

Open the [preview build](https://dsdweb-preview.lazim99.workers.dev) in desktop Chrome or Edge.
The [production site](https://dsdweb.lazim99.workers.dev) runs `main` and has no remote sharing.
Local Firefox Listener testing is covered; acceptance on real phones and in other browsers is still pending.

### LAN pairing vs. internet sharing

- **LAN without internet:** the receiver uses the [local HTTPS pairing bridge](bridge/README.md#one-step-lan-invites).
  Neither browser needs an account. The bridge can serve the web app on the LAN.
- **Internet (preview only):** register the receiver in **Share**, then send its invite key, link or QR code.
  Neither device needs an account. Use the host browser that registered the receiver to manage its invites.
  This also works on the same Wi-Fi when both devices have internet access. See [hosted setup](supabase/README.md#device-owned-internet-sharing-migration-20261219000400_remote_device_hostssql).
- **Both** use WebRTC directly between host and client, with a pinned host public key and
  host-enforced roles, revocation and control locks. Both LAN and internet invites now carry
  the host key ([#68](https://github.com/ilazim/DSDWeb/pull/68)), so first-time pairing can verify
  it independently of the server directory. Radio decryption keys are never sent
  to clients. Hosted sharing uses STUN; TURN is planned for public release.

Plan and test milestones: [docs/remote-access.md](docs/remote-access.md) ·
Core package: [packages/remote/README.md](packages/remote/README.md) ·
User guide (on `main`): [docs/guide](https://github.com/ilazim/DSDWeb/blob/main/docs/guide/README.md) ·
[Wiki](https://github.com/ilazim/DSDWeb/wiki)

Start a decode on the host, open **Share**, and create an invite. The recipient opens the link,
scans the QR code, or pastes the key in **Remote** to start the connection. The app exchanges
connection details and checks both devices automatically.

Configure the first source in **Monitor** and use **Share → Add receiver** for another source.
A client can switch receivers only when its role allows it.

## What works, by branch

**✓** available on the site · **◐** partially available · **—** unavailable on the site.
Test coverage and remaining validation are listed separately.

| Feature | Production (`main`) | Preview (`remote-access`) | Notes |
| --- | :-: | :-: | --- |
| WebAssembly decoder presets (P25 Phase 1/2, DMR, NXDN, D-STAR, YSF, dPMR, M17, EDACS, ProVoice, TETRA) | ✓ | ✓ | Recorded-fixture and browser replay coverage; TETRA requires I/Q |
| Five inputs: RTL-SDR over WebUSB, microphone/line-in, WAV file, I/Q file, local bridge/network | ✓ | ✓ | Network input uses the [local bridge](bridge/README.md) |
| Monitor, plots (spectrum, waterfall, constellation, eye) and map | ✓ | ✓ | Includes calls, events and signal quality |
| Audio playback, local WAV recordings and CSV channel/talkgroup lists | ✓ | ✓ | Browser-local storage works without an account |
| Device-only decryption keys and encrypted key-file transfer | ✓ | ✓ | Key material stays out of account sync and remote sharing |
| Single-voice in-band follow | ✓ | ✓ | Works on live DMR; P25 in-span voice follow still needs on-air validation |
| Heard tab ([#60](https://github.com/ilazim/DSDWeb/pull/60)) | ✓ | — | Main only |
| Five new dark themes with Graphite as default ([#64](https://github.com/ilazim/DSDWeb/pull/64)) | ✓ | — | Preview keeps dark, light, amber, red and OLED themes |
| Hosted email sign-in and sync | — | ✓ | The preview offers sign-in and sync for channel maps, talkgroup lists and theme preference. The production site has sign-in disabled. |
| Single-receiver WebRTC Share/Remote, host-pinned identity | — | ✓ | Hosted preview Chrome fixture flow verified (see Verification status); real-RF qualification still pending |
| LAN pairing without an account | — | ✓ | Copy-paste or QR; verified with browser replay tests |
| Internet sharing with per-member signaling | — | ◐ | Hosted preview Chrome fixture flow verified (see Verification status); real-network tests on two machines (LAN/public IP) still pending |
| Invites, roles, revocation, audit, control lock and persistent bans | — | ✓ | Host-enforced; tested with paired browsers and live access-control checks, including revoking the hosted fixture Listener. Bans persist on the host profile for LAN devices and internet accounts ([#78](https://github.com/ilazim/DSDWeb/pull/78)) |
| Client live data/audio, event history, local recording, alerts and bandwidth modes | — | ✓ | Tested with browser replays. Alerts cover talkgroups, emergencies, radio IDs and text keywords ([#71](https://github.com/ilazim/DSDWeb/pull/71)); bandwidth modes are Full, Low, Audio only and Text only, with per-mode bitrate caps ([#72](https://github.com/ilazim/DSDWeb/pull/72)) |
| Remote waterfall, constellation and eye plots ([#74](https://github.com/ilazim/DSDWeb/pull/74)) | — | ✓ | Available to permitted clients on the preview site; local Monitor plots are separate |
| Browsing, playing and downloading recordings from the host ([#76](https://github.com/ilazim/DSDWeb/pull/76)) | — | ✓ | Permitted clients can browse, play and download host recordings (role-scoped, including WAV download); separate from recording received audio locally on a permitted client |
| Listener delay | — | ✓ | Configurable per role; exercised in the #65 browser tests |
| Multiple receivers, host dashboard, receiver health and Wake Lock ([#65](https://github.com/ilazim/DSDWeb/pull/65)) | — | ✓ | Deployed to preview. Two replay sources tested; two-radio validation pending. |
| Simultaneous voice decoders within one tuner span ([#34](https://github.com/ilazim/DSDWeb/issues/34)) | — | — | In development; separate from sharing multiple sources in #65 |
| Client talkgroup picker ([#53](https://github.com/ilazim/DSDWeb/issues/53)) | — | — | Planned with #34; host-managed talkgroup permissions already work in preview |
| Configured STUN or TURN services | — | — | Direct connections first; TURN relay deferred to the public remote-access launch |
| Android (Capacitor), Linux headless host and native Kotlin client | — | — | Later milestones |
| Installable app with offline startup (PWA) | — | — | Not implemented |

## Verification status

- **Verified at this snapshot:** Chrome/Edge automated replays; live Supabase access-control checks; a
  hosted preview Chrome fixture flow that verified invite-based joining, Listener permissions (no tuning
  or event-history access), receiving replayed system/call data, and owner revocation cutting off the client;
  and checks of the hosted preview bundle for the additions above — internet-invite host-key pinning
  ([#68](https://github.com/ilazim/DSDWeb/pull/68)), radio-ID/keyword alerts
  ([#71](https://github.com/ilazim/DSDWeb/pull/71)), Text only with per-mode bitrate caps
  ([#72](https://github.com/ilazim/DSDWeb/pull/72)), role-scoped host-recording browse/play/WAV download
  ([#76](https://github.com/ilazim/DSDWeb/pull/76)), persistent bans on the host profile
  ([#78](https://github.com/ilazim/DSDWeb/pull/78)), and remote waterfall/constellation/eye plots
  ([#74](https://github.com/ilazim/DSDWeb/pull/74)).
- **Pending:** hosted guest-expiry validation for the deployed membership enforcement at sign-in
  ([#80](https://github.com/ilazim/DSDWeb/pull/80)); real-RF two-machine tests on a LAN, then direct
  internet from a public-IP host; acceptance on real phones and in other browsers (a local Firefox
  Listener test is covered, which is not real-device/browser acceptance); multi-radio validation; and
  the full permission matrix. The
  [channelizer](https://github.com/ilazim/DSDWeb/pull/66)
  has landed on `multi-decoder`; app integration is still pending.
- **Foundation:** The core from phases 0–6 is implemented; account availability depends on the
  deployment, and hardening continues. Still pending: longer
  hardware runs ([#37](https://github.com/ilazim/DSDWeb/issues/37)), P25 in-span voice-follow
  validation, hours-long hardening runs, and wider browser coverage. The public site, the user
  guide on `main`, and the [Wiki](https://github.com/ilazim/DSDWeb/wiki) have shipped.
- **Next:** complete the remaining web features and qualify sharing on the preview. Then finish
  simultaneous decoding and the client talkgroup picker together before promoting remote access to production.

The browser host can restart an RTL-SDR session after a USB fault using the same authorized,
uniquely identified dongle. The Share dashboard and remote receiver health show when recovery is
in progress or has failed. Browser hosts still need an open tab; Wake Lock helps keep a visible
host awake on supported browsers.

### Web features still to complete

- Expose the remaining remote controls for gain and PPM, trunking actions, list editing and
  starting or stopping the decoder or changing its mode ([#77](https://github.com/ilazim/DSDWeb/pull/77),
  still an open pull request). The browser client currently offers frequency tuning, trunking on/off
  and role-gated receiver switching.
- Finish sharing host-managed radio names alongside talkgroup names
  ([#81](https://github.com/ilazim/DSDWeb/pull/81), still an open pull request).
- Complete hosted guest-expiry validation for the deployed current-membership enforcement at sign-in
  ([#80](https://github.com/ilazim/DSDWeb/pull/80)).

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
