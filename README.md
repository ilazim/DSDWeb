# DSDWeb

DSDWeb is a browser-based digital voice decoder, in the spirit of DSDPlus and DSD-FME, that works on any operating
system. The [dsd-neo](https://github.com/arancormonk/dsd-neo) decoder is compiled to WebAssembly and runs in the
browser. Signals come from an RTL-SDR over WebUSB, line-in or a virtual audio cable, a WAV or I/Q file, or a network
stream through a small local bridge. The app works without an account and keeps its data in the browser. An optional
account backs up and syncs channel maps and talkgroup lists. Decryption keys and recordings never leave the device.

Try it at <https://dsdweb.lazim99.workers.dev> in desktop Chrome or Edge. The first target is Windows 10/11; macOS,
Linux, Android, Firefox and Safari come later.

Planned: an instance with a radio can share it with other users. See the [Roadmap](#roadmap).

> **This is the `remote-access` development branch.** Its preview build is at
> <https://dsdweb-preview.lazim99.workers.dev>, and every push that passes the checks deploys there. The production
> site follows `main`. Sign-in is on in the preview, because sharing over the internet needs an account. See
> [Remote access progress](#remote-access-progress) for what this branch adds.

![The Monitor view after replaying a P25 Phase 1 test recording](docs/screenshots/monitor-dark.png)

| Light | Amber | Red |
| --- | --- | --- |
| ![Light theme](docs/screenshots/monitor-light.png) | ![Amber theme](docs/screenshots/monitor-amber.png) | ![Red theme](docs/screenshots/monitor-red.png) |

The screenshots show a replay of a test recording from the dsd-neo fixtures. Pick a color theme in the top bar,
or choose System to follow the operating system's light or dark setting.

## Status

Phases 0–6 are complete and the app is in **Phase 7: hardening**. It decodes live P25 Phase 1 and DMR Tier III
trunked systems from an RTL-SDR in Chrome and Edge, and follows voice grants on real systems.

| Area | What works |
| --- | --- |
| Decoder | dsd-neo in a Web Worker: P25 Phase 1 and 2, DMR, NXDN, D-STAR, YSF, dPMR, M17, EDACS, ProVoice and TETRA presets, with the upstream I/Q fixtures passing in Node, Chrome and Edge |
| Inputs | RTL-SDR over WebUSB (frequency, gain, PPM with automatic correction, bias tee, sample rate, recovery from dongle faults); microphone or virtual audio cable; WAV and I/Q files; the [local bridge](bridge/README.md) for rtl_tcp and SDR++ audio with rigctl |
| Monitor | Readout with the exact system name (for example "DMR Tier III · Capacity Max") and site identity, calls with hold, skip and lock out, event and decoder logs, spectrum and waterfall with control and voice channel markers, constellation, eye diagram, signal quality, UTC and local clock; dark, light, amber, red, OLED dark and OLED red themes with a self-hosted font |
| Trunking | Follows voice grants with channel maps (edited in the app or imported as dsd-neo CSV) and talkgroup lists; follows only listed talkgroups, skips or mutes encrypted calls. **In-band follow** moves to voice channels inside the captured span without retuning the dongle; a span planner picks the tuner center and sample rate from the channel map and the grants heard |
| Audio and recording | AudioWorklet playback with volume and mute; decoded calls recorded as WAV files in browser storage, with playback and download |
| Keys and privacy | Single keys, keyrings, DMR talkgroup key maps and keystreams; key profiles stay in this browser and move between devices only as a passphrase-protected key file; positions from decoded traffic on a map; everything works without an account |
| Accounts | Optional email sign-in with backup and sync of channel maps and talkgroup lists (Supabase, owner-only row-level security, checked live with two test users). Not yet enabled on the live site |
| Deployment | Every change merged to main that passes the checks deploys automatically |

Live check on a DMR Tier III Capacity Max site: 5 minutes with in-band follow at 1.92 MS/s, 15 moves between the
control channel and four voice channels with no hardware retune, no dropped samples, automatic PPM locked, 21 calls
recorded.

Phase 0 feasibility results: [engine](spikes/engine/RESULTS.md), [codec2 and WAV](spikes/deps/RESULTS.md),
[RTL-SDR over WebUSB](spikes/rtl/RESULTS.md), [performance](spikes/perf/RESULTS.md).

## Remote access progress

Design and milestones: [docs/remote-access.md](docs/remote-access.md). Testing runs on a LAN first, then from a host
with a public IP address. The relay is deferred until remote access is released publicly.

| Part | State |
| --- | --- |
| Core package [`packages/remote`](packages/remote/README.md) | Done: versioned messages with size limits; built-in roles; a host-side filter that sends only allow-listed fields, never key material for any role, and refuses unlisted commands; host and device identity keys (P-256, non-extractable) with the host key pinned from the invite and a signed handshake bound to the connection; a safety number; LAN pairing by copy-paste or QR text; a WebRTC wrapper. Tested headless and in two browsers |
| Host in the app | In progress: share panel, invites with QR codes, LAN pairing, live data and control from the running decoder |
| Audio streams, internet signaling, membership and roles, web client mode, host extras | Planned: together with the host, the basic functionality, tested on the preview site before the Android app |
| Android app, headless host, native Android | After the web version works |

## Roadmap

| Next | Scope |
| --- | --- |
| Phase 7: hardening | Account hardening (server-ordered sync, purging deleted items, account deletion), sign-in on the live site, in-band follow checks on P25 and in Edge |
| Remote access (Phase 8 onward) | Share a receiver with other users over direct encrypted connections, with roles enforced by the host; a web client and a client-only Android app. Developed on the `remote-access` branch, with a preview build at <https://dsdweb-preview.lazim99.workers.dev> |

Planned for later, tracked as issues: 10-minute live runs in Chrome and Edge
([#37](https://github.com/ilazim/DSDWeb/issues/37), high priority); decoding the control channel and several voice
channels at once inside one span ([#34](https://github.com/ilazim/DSDWeb/issues/34), medium); a tab of systems,
talkgroups and radio IDs heard, with clear, encrypted or mixed flags
([#36](https://github.com/ilazim/DSDWeb/issues/36), low); measuring CPU with plots on and off
([#31](https://github.com/ilazim/DSDWeb/issues/31), low).

## Layout

| Path | What |
| --- | --- |
| `apps/web/` | React, Vite and TypeScript app |
| `packages/engine/` | WebAssembly build and TypeScript loader |
| `packages/inputs/` | WAV/PCM reader, microphone and RTL-SDR (WebUSB) inputs, capability checks |
| `packages/shared/` | Engine API types, sync row schemas and dsd-neo CSV formats |
| `packages/sync/` | Local IndexedDB store and Supabase sync adapter |
| `packages/remote/` | Remote access protocol, host filter, identity keys, signaling and WebRTC sessions |
| `supabase/` | Database migrations and account setup |
| `bridge/` | Local network bridge (Go) for rtl_tcp and SDR++ audio |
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

Run `corepack pnpm --filter @dsdweb/web dev` for the app. Both Vite dev and preview set COOP and COEP.
The Node CLI and browser ES module are under `packages/engine/dist/{node,browser}/`, with a `.wasm` next to
each JavaScript entry point. See [AGENTS.md](AGENTS.md) for patch maintenance and shared-machine job scheduling.

## License

DSDWeb is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)). See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for upstream attributions and licensing caveats.

Receiving and decoding radio traffic is regulated differently in each country. Check your local laws.
