# DSDWeb — Remote Access Preview

![DSDWeb banner: the Eye D logo and DSDWeb wordmark with the tagline Browser-based digital voice decoder](docs/images/dsdweb-banner.svg)

[![Preview: dsdweb-preview.lazim99.workers.dev](https://img.shields.io/badge/Preview-dsdweb--preview.lazim99.workers.dev-blue)](https://dsdweb-preview.lazim99.workers.dev/)
[![Production: dsdweb.inteser.xyz](https://img.shields.io/badge/Production-dsdweb.inteser.xyz-brightgreen)](https://dsdweb.inteser.xyz/)
[![CI (remote-access)](https://img.shields.io/github/actions/workflow/status/ilazim/DSDWeb/ci.yml?branch=remote-access&label=CI%20(remote-access))](https://github.com/ilazim/DSDWeb/actions/workflows/ci.yml?query=branch%3Aremote-access)
[![License: GPLv3+](https://img.shields.io/badge/License-GPLv3%2B-blue)](LICENSE)

Decode digital radio voice in your browser with [dsd-neo](https://github.com/arancormonk/dsd-neo),
running in WebAssembly on your device. Use an RTL-SDR over WebUSB, a microphone or line-in
(including virtual audio cables), a WAV or I/Q file, or a network stream through the local bridge.
Account-free receiver sharing is available on both the [production site](https://dsdweb.inteser.xyz/)
and the `remote-access` preview. This preview branch adds optional account sign-in, optional
self-hosted TURN relay support for operator-approved receivers, and unified invites enabled
for issuance on the preview ([#147](https://github.com/ilazim/DSDWeb/pull/147)); unified
invites were also enabled on production later the same day
([#150](https://github.com/ilazim/DSDWeb/pull/150)). Decryption keys stay on the device;
hosts can share recordings with permitted clients.

## Try the preview

Open the [preview site](https://dsdweb-preview.lazim99.workers.dev/) in desktop Chrome or Edge to host
a receiver. Account-free receiver sharing is also available on the
[production site](https://dsdweb.inteser.xyz/); optional account sign-in is preview-only. See the
[production README](https://github.com/ilazim/DSDWeb/blob/main/README.md) for local decoding and
production receiver sharing. Main-only features such as Heard, the expanded themes, in-app group
list creation, Heard workbook export and the redesigned mobile Remote are not on this branch. For
setup, controls, troubleshooting and browser support, use the canonical
[DSDWeb operating guide](https://github.com/ilazim/DSDWeb/blob/main/docs/guide/README.md)
maintained on `main`; this branch does not contain `docs/guide`.

### Connect with one invite

1. Start a decode on the host, open **Share**, and turn on sharing. Create an invite using one of these modes:
   - **Invite link or key:** register the receiver in **Share**. Use the same browser profile to manage
     its invites. This also works on the same Wi-Fi with internet access. See [hosted setup](supabase/README.md#device-owned-internet-sharing-migration-20261219000400_remote_device_hostssql).
   - **LAN without internet:** connect the [local HTTPS pairing bridge](bridge/README.md#one-step-lan-invites).
     The bridge can also serve the app on the LAN.
2. The recipient opens the link, scans the QR code or pastes the invite key in **Remote**. In both modes,
   neither device needs an account and the app pairs automatically, with no manual exchange of
   connection details or separate host approval ([#89](https://github.com/ilazim/DSDWeb/pull/89)).

**Unified invites:** one invite covering the routes available to the host — invited devices
try the local network first, then the hosted route — instead of separate LAN and internet
invites. The shared receiver mailbox migration is applied and issuance is enabled on the
preview ([#147](https://github.com/ilazim/DSDWeb/pull/147)) and on production
([#150](https://github.com/ilazim/DSDWeb/pull/150)); see the
[preview rollout procedure](apps/web/DEPLOY.md#unified-invites-preview-rollout-and-rollback)
for the switch and rollback. Separate LAN/internet issuance remains available, and existing
hosted receiver invites still work. New hosted grants require updated host and recipient
clients that sign invite claims ([#142](https://github.com/ilazim/DSDWeb/pull/142)).

Both modes pin the host public key ([#68](https://github.com/ilazim/DSDWeb/pull/68)) and carry radio
data and audio over encrypted WebRTC. The host enforces roles, revocation and control locks. Hosted
sharing uses STUN for direct candidates. On preview, operator-approved receivers also get optional
TURN credentials; browsers gather relay candidates alongside direct candidates and prefer a direct
pair when available, using a relay only if WebRTC selects a relayed pair. Production has no TURN
relay. A missing or unavailable relay leaves direct connectivity available. Routed/off-site browser
relay playback, saved reconnect and revocation remain pending
([#116](https://github.com/ilazim/DSDWeb/issues/116)); the offline same-subnet bridge check and
independent TURN transport check passed separately (see Verification status).

Plan and test milestones: [docs/remote-access.md](docs/remote-access.md) ·
Core package: [packages/remote/README.md](packages/remote/README.md) ·
Canonical operating guide (on `main`): [docs/guide/README.md](https://github.com/ilazim/DSDWeb/blob/main/docs/guide/README.md) ·
[Wiki](https://github.com/ilazim/DSDWeb/wiki)

Configure the first source in **Monitor** and use **Share → Add receiver** for another source.
A client can switch receivers only when its role allows it.

## What works, by branch

**Status as of 30 December 2026.** **✓** available · **◐** partially available · **—** unavailable.

| Feature | Production (`main`) | Preview (`remote-access`) | Notes |
| --- | :-: | :-: | --- |
| WebAssembly decoder presets (P25 Phase 1/2, DMR, NXDN, D-STAR, YSF, dPMR, M17, EDACS, ProVoice, TETRA) | ✓ | ✓ | Recorded-fixture and browser replay coverage; TETRA requires I/Q |
| Five inputs: RTL-SDR over WebUSB, microphone/line-in, WAV file, I/Q file, local bridge/network | ✓ | ✓ | Network input uses the [local bridge](bridge/README.md) |
| Monitor, plots (spectrum, waterfall, constellation, eye) and map | ✓ | ✓ | Includes calls, events and signal quality |
| Audio playback, local WAV recordings and CSV channel/talkgroup lists | ✓ | ✓ | Browser-local storage works without an account. Production `main` also creates group lists directly in the app and batch-deletes local call recordings ([#154](https://github.com/ilazim/DSDWeb/pull/154)); preview imports and edits group lists and has no batch deletion. |
| Device-only decryption keys and encrypted key-file transfer | ✓ | ✓ | Key material stays out of account sync and remote sharing |
| Single-voice in-band follow | ✓ | ✓ | Works on live DMR; live P25 in-span voice follow still needs on-air validation |
| Heard tab ([#60](https://github.com/ilazim/DSDWeb/pull/60)) | ✓ | — | Main only; production also exports Heard data to an Excel workbook ([#126](https://github.com/ilazim/DSDWeb/issues/126)) |
| Five new dark themes with Graphite as default ([#64](https://github.com/ilazim/DSDWeb/pull/64)) | ✓ | — | Preview keeps dark, light, amber, red and OLED themes |
| Hosted email sign-in and sync | — | ✓ | The preview offers sign-in and sync for channel maps, talkgroup lists and theme preference. The production site has sign-in disabled. |
| Single-receiver WebRTC Share/Remote, host-pinned identity | ✓ | ✓ | Promoted to production in [#122](https://github.com/ilazim/DSDWeb/pull/122). Hosted preview Chrome fixture flow and live fixed-span DMR QA ([#34](https://github.com/ilazim/DSDWeb/issues/34), [#53](https://github.com/ilazim/DSDWeb/issues/53)) verified (see Verification status); routed/WAN limits remain ([#116](https://github.com/ilazim/DSDWeb/issues/116)). |
| One-step LAN invites ([#89](https://github.com/ilazim/DSDWeb/pull/89)) | ✓ | ✓ | HTTPS bridge; neither device needs an account. A same-machine smoke test used the real bridge; preview also passed an offline same-subnet LAN check with the real bridge, direct audio, saved reconnect and revocation ([#116](https://github.com/ilazim/DSDWeb/issues/116)). |
| Internet sharing with one-step invites | ✓ | ✓ | Neither device needs an account ([#101](https://github.com/ilazim/DSDWeb/pull/101)). Production uses direct WebRTC with STUN and no TURN; preview can also offer optional TURN to approved receivers alongside direct candidates. |
| Unified receiver invite across LAN and hosted routes | ✓ | ✓ | One invite for the available routes, LAN first. Issuance is enabled on preview ([#147](https://github.com/ilazim/DSDWeb/pull/147)) and production ([#150](https://github.com/ilazim/DSDWeb/pull/150)) after the shared mailbox migration; separate LAN/internet issuance remains available. New hosted grants require updated clients with signed claims ([#142](https://github.com/ilazim/DSDWeb/pull/142)). Routed/off-site TURN acceptance remains pending — see the TURN row. |
| Invites, roles, revocation, audit, control lock and persistent bans | ✓ | ✓ | Host-enforced; tested with paired browsers and live access-control checks. Bans persist on the host profile for LAN devices and internet accounts ([#78](https://github.com/ilazim/DSDWeb/pull/78)) |
| Client live data/audio, event history, local recording, alerts and bandwidth modes | ✓ | ✓ | Tested with browser replays. Alerts cover talkgroups, emergencies, radio IDs and text keywords ([#71](https://github.com/ilazim/DSDWeb/pull/71)); bandwidth modes are Full, Low, Audio only and Text only, with per-mode bitrate caps ([#72](https://github.com/ilazim/DSDWeb/pull/72)) |
| Remote receiver controls ([#77](https://github.com/ilazim/DSDWeb/pull/77)) | ✓ | ✓ | Permission-gated tuning, gain and PPM, trunking actions, CSV list edits and session controls. Starting or changing decode mode requires host opt-in |
| Host-managed radio names ([#81](https://github.com/ilazim/DSDWeb/pull/81)) | ✓ | ✓ | Appear in permitted calls and events; browser replay covered importing and clearing names |
| Remote-only view for phones and tablets ([#85](https://github.com/ilazim/DSDWeb/pull/85)) | ✓ | ✓ | Mobile-sized browser tests passed. Production `main` uses the role-aware redesign ([#125](https://github.com/ilazim/DSDWeb/pull/125)) with Live as the default tab; preview has the earlier view. No local decoder or receiver hosting in this view; Firefox has a local Listener fixture test, while Safari/WebKit and wider device coverage are not established. |
| Remote waterfall, constellation and eye plots ([#74](https://github.com/ilazim/DSDWeb/pull/74)) | ✓ | ✓ | Available to permitted clients; local Monitor plots are separate |
| Browsing, playing and downloading recordings from the host ([#76](https://github.com/ilazim/DSDWeb/pull/76)) | ✓ | ✓ | Permitted clients can browse, play and download host recordings (role-scoped, including WAV download); separate from recording received audio locally on a permitted client |
| Listener delay | ✓ | ✓ | Configurable per role; exercised in the #65 browser tests |
| Multiple receivers, host dashboard, receiver health and Wake Lock ([#65](https://github.com/ilazim/DSDWeb/pull/65)) | ✓ | ✓ | Two replay sources tested; two-radio validation pending |
| RTL-SDR recovery after a USB fault ([#79](https://github.com/ilazim/DSDWeb/pull/79)) | ✓ | ✓ | Retries on the same authorized dongle when it has an unambiguous serial number; physical unplug/replug validation pending |
| Simultaneous voice decoders within one tuner span ([#34](https://github.com/ilazim/DSDWeb/issues/34)) and per-client talkgroup choice ([#53](https://github.com/ilazim/DSDWeb/issues/53)) | ✓ | ✓ | Both branches include [#121](https://github.com/ilazim/DSDWeb/pull/121) and the opt-in **Simultaneous trunking** toggle. Live QA passed fixed-span DMR control-plus-payload decoding and mutually scoped clear audio for two account-free listeners. Distinct-carrier overlap and listener reconnect were verified separately with synthetic replay, not as on-air overlap; live P25 in-span voice follow remains pending. |
| TURN relay | — | ◐ | Preview: optional self-hosted TURN for operator-approved receivers, advertised alongside direct candidates; no receiver gets relay credentials by default. WebRTC prefers direct and uses a relay only if it selects a relayed pair. Production excluded TURN in [#122](https://github.com/ilazim/DSDWeb/pull/122) and has no TURN. Offline same-subnet bridge playback, saved reconnect and revocation passed on preview; routed/off-site browser relay acceptance remains pending ([#116](https://github.com/ilazim/DSDWeb/issues/116)), while an independent external test passed authenticated UDP/TLS TURN transport. A deployment-specific routing issue is tracked in [#129](https://github.com/ilazim/DSDWeb/issues/129). |
| Android client | ◐ | ◐ | Native Kotlin Remote client ([apps/android/README.md](apps/android/README.md)); the same source tree is now on both branches. Version 0.5.0 merged on this branch in [#144](https://github.com/ilazim/DSDWeb/pull/144) (unified invites and Owner sharing, superseding 0.4.0 from [#135](https://github.com/ilazim/DSDWeb/pull/135)) and is published as the [0.5.0 debug prerelease](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.5.0-preview) for Android 8+. The exact published artifact passed emulator checks against the live preview/shared backend in [#149](https://github.com/ilazim/DSDWeb/pull/149); physical-device testing, native TURN and real RTL-SDR control remain pending. |
| Headless host and Linux server | ◐ | — | Production offers the separate [headless receiver 0.1.0 prerelease](https://github.com/ilazim/DSDWeb/releases/tag/headless-v0.1.0-preview) for testing on Windows and Linux x64 ([#155](https://github.com/ilazim/DSDWeb/pull/155)); strictly for testing, functionality is not guaranteed, and it is not part of the hosted preview. |
| Installable app with offline startup (PWA) | — | — | Not implemented |

## Verification status

- **Production:** [#122](https://github.com/ilazim/DSDWeb/pull/122) promoted account-free internet and
  offline LAN receiver sharing, roles, revocation, recordings and receiver controls to `main`; TURN was
  excluded. Production has no TURN relay and has sign-in disabled. Unified invites and the Android 0.5.0
  source followed in [#149](https://github.com/ilazim/DSDWeb/pull/149) (production issuance default-off in
  that deploy), and [#150](https://github.com/ilazim/DSDWeb/pull/150) enabled unified issuance on
  production; its deploy succeeded.
- **Hosted preview:** a Chrome fixture test verified invite-based joining, Listener permissions (no tuning
  or event-history access), receipt of replayed system and call data, and owner revocation cutting off the
  client. Supabase access-control checks also passed. The one-step invite flow is deployed for hosted and
  LAN use ([#89 deployment](https://github.com/ilazim/DSDWeb/actions/runs/49746009686)).
- **Account-free hosting:** Chrome and Edge fixture tests exercised signed-out hosting and joining
  with migrated PostgreSQL and real WebRTC ([#101](https://github.com/ilazim/DSDWeb/pull/101)).
- **Android Remote 0.5.0 preview (published, emulator-verified):**
  [#144](https://github.com/ilazim/DSDWeb/pull/144) merged unified invites and Owner sharing on this
  branch (superseding the refreshed 0.4.0 client from [#135](https://github.com/ilazim/DSDWeb/pull/135)),
  and the build is published as the [0.5.0 debug prerelease](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.5.0-preview).
  Its checks covered the debug build, JVM tests and lint, and an Android API 35 emulator; the exact
  published artifact then passed fresh legacy and unified invites, saved reconnect, non-silent playback
  and revocation against the live preview/shared backend in [#149](https://github.com/ilazim/DSDWeb/pull/149).
  Physical-device testing, including the longer locked-screen acceptance run in
  [apps/android/README.md](apps/android/README.md), native TURN and real RTL-SDR control are still pending.
- **Unified invites (enabled on preview and production):** local browser fixtures cover the unified
  LAN-first path, saved reconnect via hosted signaling, Owner-only phone issuance, denial and
  revocation, and a hosted-only unified invite trying direct before optional TURN. Issuance was enabled
  on the preview in [#147](https://github.com/ilazim/DSDWeb/pull/147) and on production in
  [#150](https://github.com/ilazim/DSDWeb/pull/150), each with a successful deploy; live acceptance on
  the preview deploy `878e73b` covered unified LAN, hosted direct, offline bridge, Owner issuance,
  Operator denial, saved reconnect and revocation in [#149](https://github.com/ilazim/DSDWeb/pull/149).
  New hosted grants require the signed-claim clients from [#142](https://github.com/ilazim/DSDWeb/pull/142),
  merged and deployed on this branch; that PR's own verification was local/emulator only, with no
  physical-phone or hosted tests claimed there. The
  [no-RF preview acceptance](apps/web/DEPLOY.md#no-rf-preview-acceptance) remains the bounded recheck.
  Routed/off-site TURN playback remains a separate [#116](https://github.com/ilazim/DSDWeb/issues/116) check.
- **Offline LAN (preview):** on preview `337de8e`, with the real HTTPS pairing bridge, no internet
  uplink and no ICE servers, a signed-out Listener selected a direct host/host pair and played the
  clear fixture over Opus. After a reload, saved access reconnected automatically and played the same
  fixture; host revocation closed the active peer and refused a saved-access reconnect
  ([#116 comment](https://github.com/ilazim/DSDWeb/issues/116#issuecomment-7896756682)).
- **TURN transport and routed browser acceptance (preview):**
  [#120](https://github.com/ilazim/DSDWeb/pull/120) deployed optional self-hosted TURN for
  operator-approved receivers; the migration enables no receivers by default. An independent external
  test verified authenticated bidirectional TURN transport over UDP and TLS. In the guarded browser
  retry, default cases obtained relay credentials and an answer but selected no ICE candidate pair;
  browser relayed audio, saved-access reconnect and revocation on routed/off-site paths remain
  unverified ([#116](https://github.com/ilazim/DSDWeb/issues/116)). A deployment-specific local-network
  routing issue is tracked in [#129](https://github.com/ilazim/DSDWeb/issues/129).
- **LAN and mobile tests:** Chrome/Edge replay tests used a simulated LAN mailbox. A same-machine smoke
  test used the real Go HTTPS bridge with outside-network requests blocked, paired a signed-out client,
  and verified revocation; the preview offline same-subnet LAN check above extends this. The mobile view
  has browser-emulation coverage; Firefox has a local Listener fixture test. Phone-and-computer LAN
  pairing is reported in the [release verification](https://github.com/ilazim/DSDWeb/wiki/Status-and-Roadmap#what-was-verified);
  Safari/WebKit, broader physical-device coverage and routed-network parity are not established.
- **Pending:** physical RF on a LAN and from a public-IP host, broader physical-device and browser
  coverage, multiple radios, the full permission matrix, routed/off-site browser TURN relay
  selection, playback, saved reconnect and revocation ([#116](https://github.com/ilazim/DSDWeb/issues/116)),
  and hosted guest expiry for the deployed membership recheck
  ([#80](https://github.com/ilazim/DSDWeb/pull/80)).
- **Simultaneous trunking and per-client talkgroups:** both branches contain
  [#121](https://github.com/ilazim/DSDWeb/pull/121) and the opt-in **Simultaneous trunking** toggle.
  QA passed live fixed-span DMR control-plus-payload decoding
  ([#34](https://github.com/ilazim/DSDWeb/issues/34)) and mutually scoped clear audio for two
  account-free listeners ([#53](https://github.com/ilazim/DSDWeb/issues/53)); distinct-carrier
  overlap and listener reconnect were verified separately with synthetic replay, not as on-air
  overlap. Live P25 in-span voice-follow validation remains pending.
- **Foundation:** The core from phases 0–6 is implemented; account availability depends on the
  deployment, and hardening continues. Still pending: longer
  hardware runs ([#37](https://github.com/ilazim/DSDWeb/issues/37)), live P25 in-span voice-follow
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
