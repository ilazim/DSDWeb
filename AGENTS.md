# Working on DSDWeb

`apps/web/` is the Vite/React shell. `packages/engine/` builds and exports the Node CLI and browser
ES module; `packages/inputs/` and `packages/shared/` hold TypeScript contracts and WAV support.
`tests/` contains Node replay and Playwright coverage; Vitest tests live with their packages.
`spikes/` preserves Phase 0 experiments. `packages/sync/` holds the IndexedDB store and Supabase
adapter; `supabase/` holds migrations and [account setup](supabase/README.md). `bridge/` holds the
local network bridge. `apps/web/DEPLOY.md` covers web hosting. `server/` holds the Rust native
receiver and its Node/Chromium LAN launcher. See the [headless receiver guide](docs/guide/HEADLESS_RECEIVER.md)
and [package runbook](server/lan/PACKAGE.md) for the private Windows and Linux x64 builds.

## Accounts and storage

The app is fully usable without an account and keeps its data in browser storage: IndexedDB
through `@dsdweb/sync` (scope `local`) and OPFS for recordings. Don't use cookies. An account is
optional and adds backup and sync between devices; decryption keys and call recordings never
sync. Keep hosting replaceable: Cloudflare and Supabase are current choices,
so avoid host-only features and reach Supabase only through `@dsdweb/sync`.

The headless receiver keeps its bound Chromium profile, TLS keys and any hosted owner credential
in private local files outside the served web root. Keep the profile and its HTTPS origins together
across restarts. Hosted registration is an explicit [operator step](server/lan/provision-hosted.md);
the packaged receiver uses the existing mailbox with direct-only media.

The `spikes/` build scripts predate the submodule layout. They build from a dsd-neo checkout with the
patch series applied as commits (branch `dsdweb/wasm`, see the patch workflow below), not from the
upstream submodule. Use `pnpm build:engine` for current work.

## Engine worker

`createEngine({ moduleUrl })` from `@dsdweb/engine` starts a dedicated worker for each
run. Serve `dsd-neo.mjs` alongside `dsd-neo.wasm` on a cross-origin isolated page.
Register `engine.subscribe(['call', 'status'], handler)` and `engine.onExit(handler)` before
`await engine.start({ input: { kind: 'wav', data }, mode: 'p25-phase1' })`. Use a
`Uint8Array` for `data`; I/Q replay takes `{ kind: 'iq', data, sidecar }` with the sidecar JSON text.
`engine.stop()` closes the current session; start again on the same client to replay another file.
Pass `beforeDecode(command)` to `start` for queries that must complete before a short replay begins.

For voice playback, resume an `AudioContext` from a user gesture and `await engine.audio.attach(context)`
before starting. Set `engine.audio.volume` or `.muted`, and read `.stats` for underruns,
overruns and drain state. Use I/Q `replayRate: 'realtime'` for paced playback, or pass
`onPcm` to capture raw decoder PCM. See [audio format and buffering](packages/engine/AUDIO.md).

## Live inputs

Use `detectInputCapabilities()` from `@dsdweb/inputs` to show browser, microphone,
WebUSB and isolation support. From a user gesture, open `await openMicrophone(deviceId)`
or `await RtlSdrInput.connect(settings)`; pass the source directly as `engine.start({ input, mode })`.
Stop the engine and `await input.close()` when done. Close the microphone to release its
media track. The microphone exposes `.level` (peak, clipping, dropped samples) and `.inverted`.

`RtlSdrInput.getDevices()` lists already-granted devices. Use `setFrequency`, `setGain`
(`null` for automatic), `setPpm`, and `setBiasTee` on a running receiver. Frequency
uses the decoder's retune command; gain, PPM and bias tee are applied by the USB worker.
`.status` reports the requested and tuner-reported center frequencies (including the decoder's
offset), sample rate, bytes read/dropped, and reopen count. Set sample rate before start. The USB worker drains bulk reads before
retunes and reopens the same dongle on a retryable control-write failure.

The worker uses the native API's NDJSON protocol over `postMessage` and a private,
socket-free session; see [the transport notes](packages/engine/API-TRANSPORT.md).
Use `command('list_commands')` for discovery. To type another command, add its params
and successful result to `ApiCommands` in `packages/shared/src/engine-api.ts` using
`third_party/dsd-neo/docs/api.md`; API errors use the common `ApiResponse` envelope.

## Build and test

For remote pairing, the receiver owner issues one permission-bound invite. Opening its QR/link or
pasting the key starts the connection on both LAN and internet. Keep SDP exchange and identity proof
behind the signaling adapter; don't add manual code comparisons or approvals. LAN with no internet
uses the local HTTPS bridge for signaling, and can load the built web app from the same bridge.
On the headless receiver a trusted local operator issues a single-device view or clear-audio grant
and starts the source manually. Use the [package runbook](server/lan/PACKAGE.md) for the pinned
native build and platform-specific lifecycle, and the synthetic replay before testing live input.

Initialize `git submodule update --init --recursive` and run `corepack pnpm install --frozen-lockfile`.
Use `corepack pnpm build:engine`, `corepack pnpm build`, `corepack pnpm typecheck`, `corepack pnpm test`
and `corepack pnpm test:e2e`. `tools/verify-phase1.ps1` runs those five checks in that order and writes
`build/verify-phase1.log`. After installation, run it in a heavy job on shared Windows machines.

The engine uses the pinned `tools/emsdk-version`, `EMSDK` or `.tools/emsdk`, and CMake/Ninja on PATH.
Sources and CMake state are under `build/wasm/`; deliverables are under `packages/engine/dist/`.
Playwright uses installed Chrome/Edge on Windows, port 8791 (override with `DSDWEB_TEST_PORT`) for the local server, and logs to
`playwright-report/`, `test-results/` and `build/test-results/`.

## Shared Windows workstation

- Work in your assigned worktree. Do not install or modify a shared `.tools` junction. Keep caches
  in your worktree or user profile. Use `Set-ExecutionPolicy -Scope Process Bypass -Force; . tools\env.ps1`
  in each PowerShell shell. Keep `core.autocrlf=false`; `.gitattributes` sets `.ps1` checkout to CRLF.
- Invoke scripts with `powershell -NoProfile -ExecutionPolicy Bypass -File <script>`. Quote arguments
  such as `'-DVAR=3.5'` so PowerShell preserves the dot. For native stderr, set
  `$ErrorActionPreference='Continue'` and use `2>&1 | ForEach-Object { "$_" }`; check `$LASTEXITCODE`.
- Before a build, test suite or browser run longer than a few seconds, reserve a heavy-job slot.
  Run `wait` with a short foreground timeout (~20 seconds). If queued, wait for admission. Claim
  the printed ticket within two minutes, and keep the claim in the foreground for the whole job.

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$oc = Join-Path $env:LOCALAPPDATA 'Programs\@openchamberelectron'
$heavy = Join-Path $oc 'OpenChamber Server.exe'
$cli = Join-Path $oc 'resources\app.asar.unpacked\node_modules\@openchamber\web\build\bin\heavy.cjs'
& $heavy $cli wait 'DSDWeb: build and test'
# Substitute the printed ticket.
$claim = Start-Process -FilePath $heavy -ArgumentList ('"{0}" claim TICKET -- powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-phase1.ps1' -f $cli) -NoNewWindow -PassThru
$claim.WaitForExit()
$claim.ExitCode
```

Have the child command write its own log; redirecting the claim's output with `*>` can leave an
empty file. If Defender temporarily locks a new object file, rerun under a new slot; Ninja resumes.
Use assigned ports, and coordinate any access to shared radio hardware.

## dsd-neo patch workflow

From the root, make an independent development clone of the submodule and apply the patch series:

```powershell
$pin = git -C third_party/dsd-neo rev-parse HEAD
$root = (Get-Location).Path
git clone --no-hardlinks third_party/dsd-neo build/dsd-neo-dev
git -C build/dsd-neo-dev switch -c dsdweb/wasm $pin
$patches = @(Get-ChildItem patches/dsd-neo/*.patch | Sort-Object Name)
git -C build/dsd-neo-dev am @($patches.FullName)
# Edit and commit in build/dsd-neo-dev, then export the whole series to a scratch directory.
git -C build/dsd-neo-dev format-patch -o "$root/build/exported-patches" "$pin..HEAD"
```

Review and replace the corresponding patches under `patches/dsd-neo/`, removing any superseded files.
Verify with `pnpm build:engine` and the tests. The normal build stages tracked sources, applies the
patches there, and never edits the submodule. Upgrade an upstream dependency by updating its gitlink
and reviewing affected patches, tests and notices.

## CI

CI uses a single Linux job with cancellation for superseded runs. It caches the pinned emsdk and
separately caches the staged engine build keyed by submodule commits, patches and build script. Keep
the suite serial on shared runners; failure artifacts contain reports and decoder logs.

A push to main that passes `verify` deploys the site to Cloudflare Workers (`deploy` job, repository secrets
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`). A push to `remote-access` deploys the same way to a separate
preview Worker, `dsdweb-preview`, at `https://dsdweb-preview.lazim99.workers.dev`; live remote access tests use that
preview, never production. Pull requests never deploy and never see the secrets. Both deployed sites
include internet receiver sharing and the public browser DB config it needs. Production builds account
sign-in only with `DSDWEB_ACCOUNTS=on`; preview keeps sign-in unless `DSDWEB_ACCOUNTS=off`.
Don't deploy by hand while CI deploys, or the two may overwrite each other.
