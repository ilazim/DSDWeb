# DSDWeb — Remote Access Preview

[![Preview: dsdweb-preview.lazim99.workers.dev](https://img.shields.io/badge/Preview-dsdweb--preview.lazim99.workers.dev-blue)](https://dsdweb-preview.lazim99.workers.dev/)
[![Production: dsdweb.inteser.xyz](https://img.shields.io/badge/Production-dsdweb.inteser.xyz-brightgreen)](https://dsdweb.inteser.xyz/)
[![CI (remote-access)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=remote-access&label=CI%20(remote-access))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Aremote-access)
[![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE)

Decode digital radio voice in your browser with [dsd-neo](https://github.com/arancormonk/dsd-neo),
running in WebAssembly on your device. Use an RTL-SDR over WebUSB, a microphone or line-in
(including virtual audio cables), a WAV or I/Q file, or a network stream through the local bridge.
The `remote-access` preview adds receiver sharing and optional account sync. Decryption keys stay
on the device; hosts can share recordings with permitted clients.

## Try the preview

Open the [preview site](https://dsdweb-preview.lazim99.workers.dev/) in desktop Chrome or Edge to host
a receiver. Receiver sharing and account sign-in are unavailable on the
[production site](https://dsdweb.inteser.xyz/). See the
[production README](https://github.com/ilazim/DSDWeb/blob/main/README.md) for local decoding.

### Connect with one invite

1. Start a decode on the host, open **Share**, and turn on sharing. Create an invite using one of these modes:
   - **Invite link or key:** register the receiver in **Share**. Use the same browser profile to manage
     its invites. This also works on the same Wi-Fi with internet access. See [hosted setup](supabase/README.md#device-owned-internet-sharing-migration-20261219000400_remote_device_hostssql).
   - **LAN without internet:** connect the [local HTTPS pairing bridge](bridge/README.md#one-step-lan-invites).
     The bridge can also serve the app on the LAN.
2. The recipient opens the link, scans the QR code or pastes the invite key in **Remote**. In both modes,
   neither device needs an account and the app pairs automatically, with no manual exchange of
   connection details or separate host approval ([#89](https://github.com/ilazim/DSDWeb/pull/89)).

Both modes pin the host public key ([#68](https://github.com/ilazim/DSDWeb/pull/68)) and use direct
WebRTC for radio data. The host enforces roles, revocation and control locks. Hosted sharing uses
STUN; TURN relay is planned.

Plan and test milestones: [docs/remote-access.md](docs/remote-access.md) ·
Core package: [packages/remote/README.md](packages/remote/README.md) ·
User guide (on `main`): [docs/guide](https://github.com/ilazim/DSDWeb/blob/main/docs/guide/README.md) ·
[Wiki](https://github.com/ilazim/DSDWeb/wiki)

Configure the first source in **Monitor** and use **Share → Add receiver** for another source.
A client can switch receivers only when its role allows it.

## What works, by branch

**Status as of 16 December 2026.** **✓** available · **◐** partially available · **—** unavailable.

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
| One-step LAN invites ([#89](https://github.com/ilazim/DSDWeb/pull/89)) | — | ✓ | HTTPS bridge; neither device needs an account. A same-machine smoke test used the real bridge |
| Internet sharing with one-step invites | — | ✓ | Neither device needs an account ([#101](https://github.com/ilazim/DSDWeb/pull/101)). Direct WebRTC uses STUN; TURN relay is planned. |
| Invites, roles, revocation, audit, control lock and persistent bans | — | ✓ | Host-enforced; tested with paired browsers and live access-control checks. Bans persist on the host profile for LAN devices and internet accounts ([#78](https://github.com/ilazim/DSDWeb/pull/78)) |
| Client live data/audio, event history, local recording, alerts and bandwidth modes | — | ✓ | Tested with browser replays. Alerts cover talkgroups, emergencies, radio IDs and text keywords ([#71](https://github.com/ilazim/DSDWeb/pull/71)); bandwidth modes are Full, Low, Audio only and Text only, with per-mode bitrate caps ([#72](https://github.com/ilazim/DSDWeb/pull/72)) |
| Remote receiver controls ([#77](https://github.com/ilazim/DSDWeb/pull/77)) | — | ✓ | Permission-gated tuning, gain and PPM, trunking actions, CSV list edits and session controls. Starting or changing decode mode requires host opt-in |
| Host-managed radio names ([#81](https://github.com/ilazim/DSDWeb/pull/81)) | — | ✓ | Appear in permitted calls and events; browser replay covered importing and clearing names |
| Remote-only view for phones and tablets ([#85](https://github.com/ilazim/DSDWeb/pull/85)) | — | ✓ | Mobile-sized browser tests passed. No local decoder or receiver hosting in this view; physical-device acceptance is pending |
| Remote waterfall, constellation and eye plots ([#74](https://github.com/ilazim/DSDWeb/pull/74)) | — | ✓ | Available to permitted clients on the preview site; local Monitor plots are separate |
| Browsing, playing and downloading recordings from the host ([#76](https://github.com/ilazim/DSDWeb/pull/76)) | — | ✓ | Permitted clients can browse, play and download host recordings (role-scoped, including WAV download); separate from recording received audio locally on a permitted client |
| Listener delay | — | ✓ | Configurable per role; exercised in the #65 browser tests |
| Multiple receivers, host dashboard, receiver health and Wake Lock ([#65](https://github.com/ilazim/DSDWeb/pull/65)) | — | ✓ | Two replay sources tested; two-radio validation pending |
| RTL-SDR recovery after a USB fault ([#79](https://github.com/ilazim/DSDWeb/pull/79)) | — | ✓ | Retries on the same authorized dongle when it has an unambiguous serial number; physical unplug/replug validation pending |
| Simultaneous voice decoders within one tuner span ([#34](https://github.com/ilazim/DSDWeb/issues/34)) and per-client talkgroup choice ([#53](https://github.com/ilazim/DSDWeb/issues/53)) | — | — | [#94](https://github.com/ilazim/DSDWeb/pull/94) passed CI and merged into `multi-decoder`. On-air validation is pending. Host-managed talkgroup permissions already work on preview. |
| TURN relay | — | — | Deferred to the public remote-access launch |
| Android (Capacitor), Linux headless host and native Kotlin client | — | — | Later milestones |
| Installable app with offline startup (PWA) | — | — | Not implemented |

## Verification status

- **Hosted preview:** a Chrome fixture test verified invite-based joining, Listener permissions (no tuning
  or event-history access), receipt of replayed system and call data, and owner revocation cutting off the
  client. Supabase access-control checks also passed. The one-step invite flow is deployed for hosted and
  LAN use ([#89 deployment](https://github.com/ilazim/DSDWeb/actions/runs/49746009686)).
- **Account-free hosting:** Chrome and Edge fixture tests exercised signed-out hosting and joining
  with migrated PostgreSQL and real WebRTC ([#101](https://github.com/ilazim/DSDWeb/pull/101)).
- **LAN and mobile tests:** Chrome/Edge replay tests used a simulated LAN mailbox. A same-machine smoke
  test used the real Go HTTPS bridge with outside-network requests blocked, paired a signed-out client,
  and verified revocation. The mobile view has browser-emulation coverage; Firefox has a local Listener test.
- **Pending:** two-device offline LAN, physical RF on a LAN and from a public-IP host, real phones and
  wider browser acceptance, multiple radios, the full permission matrix, and hosted guest expiry for
  the deployed membership recheck ([#80](https://github.com/ilazim/DSDWeb/pull/80)).
- **Multi-decoder development:** the [channelizer](https://github.com/ilazim/DSDWeb/pull/66) landed on
  `multi-decoder`. [#94](https://github.com/ilazim/DSDWeb/pull/94) combines receiver integration and the
  talkgroup picker; the combined development checkout has Chrome/Edge replay and remote unit-test
  evidence, including isolation of overlapping audio and metadata.
- **Foundation:** The core from phases 0–6 is implemented; account availability depends on the
  deployment, and hardening continues. Still pending: longer
  hardware runs ([#37](https://github.com/ilazim/DSDWeb/issues/37)), P25 in-span voice-follow
  validation, hours-long hardening runs, and wider browser coverage. The public site, the user
  guide on `main`, and the [Wiki](https://github.com/ilazim/DSDWeb/wiki) have shipped.

The browser host can restart an RTL-SDR session after a USB fault using the same authorized,
uniquely identified dongle. The Share dashboard and remote receiver health show when recovery is
in progress or has failed. Browser hosts still need an open tab; Wake Lock helps keep a visible
host awake on supported browsers.

## Screenshots

See the [production Monitor and theme gallery](https://github.com/ilazim/DSDWeb/blob/main/README.md#screenshots)
for screenshots from a P25 Phase 1 replay.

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
