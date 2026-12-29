# Local LAN compatibility host

For a reusable Windows or Linux install, see the [portable host package](PACKAGE.md). The following smoke launcher still provides a separate loopback test with disposable TLS and browser state.

This test launcher connects the Rust receiver to DSDWeb's existing `HostService` and LAN mailbox adapter. A dedicated headless Chrome profile provides WebRTC and uses the existing browser identity and membership stores. The Go bridge serves the unchanged web application and exchanges signed offers and answers over HTTPS. The client then uses the normal signed Remote v3 session on ordered `live` and unordered `spectrum` data channels. The Rust CLI still starts, supervises, and reaps the decoder.

The test launcher only binds loopback and by default issues an expiring one-device unified invite with `live.view` only. It forwards receiver health and the decoder's system readout through the existing role filter. Unknown call identities remain withheld.

## Run the Windows compatibility smoke

Use Windows Chrome, Node 24, the repository's frozen pnpm dependencies, Go 1.26, Rust, and OpenSSL in the `RadioFoundry-Build` WSL distro. Build the Rust receiver as described in [the receiver README](../README.md) and build the bridge from `bridge/` with `go build -trimpath -o ../build/headless-lan-bridge.exe .`. Use `corepack pnpm build:engine` to stage the pinned decoder and channelizer artifacts. If the matching decoder artifacts are already available, build just the missing kernel with `corepack pnpm --filter @dsdweb/channelizer build:kernel`. Then build the unchanged web app into a dedicated empty output directory:

```powershell
$env:VITE_DSDWEB_ACCOUNTS = 'off'
$env:VITE_DSDWEB_INTERNET = 'off'
$env:VITE_DSDWEB_UNIFIED_INVITES = 'on'
$env:VITE_DSDWEB_RELAY = 'off'
Remove-Item Env:DSDWEB_E2E -ErrorAction SilentlyContinue
corepack pnpm --filter @dsdweb/web exec vite build --outDir (Join-Path (Get-Location) 'build\headless-lan-client') --emptyOutDir
```

Under the Windows heavy-job lease, run from the repository root with the pinned native Windows decoder and upstream clear I/Q fixture directory:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File server\lan\verify-windows.ps1 `
  -Bridge build\headless-lan-bridge.exe `
  -Runner server\target\release\dsdweb-headless.exe `
  -Decoder C:\local\dsd-neo\bin\dsd-neo.exe `
  -Fixtures third_party\dsd-neo\tests\fixtures\iq `
  -App build\headless-lan-client
```

The smoke uses a fresh profile and certificate, with the certificate pinned in the isolated Chrome instances only. It doesn't change the system trust store. The default ports are `18876` and `18877`; override them with `-BridgePort` and `-HostPort` if they are occupied. The run prints its log directory under `build/headless-lan-smoke-*`, never the invite key. Private keys and the test invite file are cleaned up. The log directory includes the isolated host profile; keep it private and remove it when you no longer need it.

To try the same flow manually on the workstation, append `-Interactive`. Run `issue` at the prompt. Open the indicated loopback URL in a fresh Chrome profile with the printed certificate SPKI pin (use a separate `--user-data-dir`, so these Chrome flags do not apply to your normal profile). Read the private invite file into the clipboard without echoing it, then paste it into **Invite key or link** in the client. Run `replay` after connecting. Reload the client in that same profile to exercise saved reconnect, then run `revoke` and check that reconnect is refused. Use `stop` to close the host and bridge.

## Run the clear audio variant

Build the [patched native decoder](../README.md#opt-in-clear-audio) and append `-ClearAudio` to the smoke command. Add `-ReplayMode dmr` for the pinned synthetic DMR fixture; the default is P25 Phase 1. To run the Rust receiver and decoder in WSL with the bridge and Chrome on Windows, also pass `-ReceiverDistro RadioFoundry-Build` and point `-Runner` and `-Decoder` at the Linux executables in the mounted workspace. Make the decoder's native runtime libraries available inside that distro. In `-Interactive -ClearAudio`, use `issue-audio` to grant `live.view` and `audio.listen` for one device. The ordinary `issue` still grants only `live.view`.

For the workstation build paths used by the WSL/Chrome smoke, the joint test command is below. If the native libraries are in a private dependency directory, export its Linux `LD_LIBRARY_PATH` through `WSLENV` in this PowerShell session before running it.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File server\lan\verify-windows.ps1 `
  -Bridge build\headless-lan-bridge.exe `
  -Runner build\headless-target-linux\release\dsdweb-headless `
  -Decoder build\native-clear-linux\apps\dsd-cli\dsd-neo `
  -Fixtures build\dsd-neo-native-dev\tests\fixtures\iq `
  -App build\headless-lan-client -ReceiverDistro RadioFoundry-Build -ClearAudio -Interactive
```

In Chrome, open the invite, click **Enable audio** if shown, then run `replay`. Run `revoke` while audio is playing to close the session and discard pending audio; the client must get a new grant to listen again. The automated smoke checks the negotiated Opus codec, non-silent samples in the client's playback graph, absence of media on the metadata-only grant, and unchanged audio counters after revocation and another replay.

## Named RTL-SDR DMR receive

With the device owner's release and under the shared-radio and Windows heavy-job leases, prepare a private `build\dmr-receive.conf` for the authorized channel. `decoder` is the path to the patched Windows `dsd-neo.exe` with RTL-SDR enabled and its DLLs alongside it:

```ini
decoder=F:\Workspace\DSDWeb-headless-core\build\native-clear-windows\prefix\bin\dsd-neo.exe
source=rtl
rtl_serial=00000001
frequency_hz=460500000
gain_db=0
ppm=0
mode=dmr
dmr_cc=1
dmr_tg=1
timeout_seconds=60
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File server\lan\verify-windows.ps1 `
  -Bridge build\headless-lan-bridge.exe -Runner server\target\release\dsdweb-headless.exe `
  -App build\headless-lan-client -ReceiveConfig build\dmr-receive.conf -ClearAudio -Interactive
```

The launcher only starts the receiver on the `receive` command. Both slots are eligible, but only checked voice for the configured color code and group reaches an `issue-audio` listener. A bounded window without a qualifying call does not establish audio readiness. Revoke the grant and `stop` when finished.

## One-shot DMR Remote acceptance

Use the pinned RTL-capable Windows native decoder, the Windows Rust receiver, and the unchanged Chrome client build above. Under a Windows heavy-job lease, run this hardware-free acceptance test first:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File server\lan\verify-windows.ps1 `
  -Bridge build\headless-lan-bridge.exe -Runner server\target\release\dsdweb-headless.exe `
  -Decoder build\native-clear-windows\prefix\bin\dsd-neo.exe `
  -App build\headless-lan-client -Fixtures build\dsd-neo-native-dev\tests\fixtures\iq -DmrAcceptance
```

Acceptance pairs a fresh client with a one-use audio grant and waits for its audio track before starting a receiver process. The hardware-free mode uses `dmr_voice_synth.iq`, interrupted by a recorded USB-recovery gap, then starts a fresh synthetic group call. It checks non-silent Opus before and after the gap, receiver Down and playback drain, revocation, and refusal of the saved device. The usual `-ClearAudio -ReplayMode dmr` smoke remains available for the intact fixture.

For the authorized live session, replace `-Fixtures ... -DmrAcceptance` with `-DmrAcceptance -OwnerReleased` **only after a fresh owner release**. This reserves serial `00000001` and makes one receive-only attempt on **460.500 MHz, CC1/TG1, +44 ppm, requested manual gain 20 dB**, with both slots eligible. The default is 60 seconds; pass `-LiveSeconds 180` for a three-minute window. The host's independent watchdog is three seconds longer, and the host stops the receiver if the browser test fails. The launcher checks Down, playback drain, revocation, and saved reconnect without reopening RF. It reports telemetry readiness, checked/non-silent frame totals by slot, PCM resets, and browser RTP/playback aggregates. A reset alone does not identify a physical USB recovery; the live run does not induce one. The interface does not report independent sample counts or tuner-applied gain/PPM. No non-silent target frames yields exit `3` (inconclusive); other acceptance failures yield exit `1`.

Acceptance keeps the session and admin endpoints on loopback, uses ephemeral browser contexts, and drops call telemetry from the browser host. The receipt at `build/headless-lan-smoke-*/smoke.log` contains only aggregate results. The test does not record RF, screenshots, or traces. It removes the scratch private key and invite on exit.

Live acceptance requires the Rust receiver's private final outcome to confirm that it reached the exact configured deadline and reaped its decoder. The host also requires exit `1`, receiver Down, and no requested or watchdog stop. Missing, duplicate, or out-of-order outcomes fail acceptance. The outcome record stays local to the host; the receipt logs only the aggregate deadline verdict. Earlier live receipts without this outcome establish playback and revocation only, not deadline attribution.

### Second-device prerequisites

The loopback certificate pin is for the isolated Chrome processes. Testing an unchanged Android release needs a separately authorized LAN-reachable HTTPS origin and a matching certificate chain the installed APK already trusts (including the origin hostname or IP in the certificate SAN), plus the matching private key held by the local HTTPS host. The signed invite must name that same signaling origin. The local admin endpoint can remain loopback. This launcher does not expose a second-device endpoint or change device trust.
