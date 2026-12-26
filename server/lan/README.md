# Local LAN compatibility host

This test launcher connects the Rust receiver to DSDWeb's existing `HostService` and LAN mailbox adapter. A dedicated headless Chrome profile provides WebRTC and uses the existing browser identity and membership stores. The Go bridge serves the unchanged web application and exchanges signed offers and answers over HTTPS. The client then uses the normal signed Remote v3 session on ordered `live` and unordered `spectrum` data channels. The Rust CLI still starts, supervises, and reaps the decoder.

The test launcher only binds loopback, launches clear I/Q replay, and by default issues an expiring one-device unified invite with `live.view` only. It forwards receiver health and the decoder's system readout through the existing role filter. Unknown call identities remain withheld.

## Run the Windows compatibility smoke

Use Windows Chrome, Node 24, the repository's frozen pnpm dependencies, Go 1.26, Rust, and OpenSSL in the `RadioFoundry-Build` WSL distro. Build the Rust receiver as described in [the receiver README](../README.md) and build the bridge from `bridge/` with `go build -trimpath -o ../build/headless-lan-bridge.exe .`. Build the unchanged web app with the repository's engine artifacts available, and use a dedicated output directory:

```powershell
$env:VITE_DSDWEB_ACCOUNTS = 'off'
$env:VITE_DSDWEB_INTERNET = 'off'
$env:VITE_DSDWEB_UNIFIED_INVITES = 'on'
$env:VITE_DSDWEB_RELAY = 'off'
Remove-Item Env:DSDWEB_E2E -ErrorAction SilentlyContinue
corepack pnpm --filter @dsdweb/web exec vite build --outDir (Join-Path (Get-Location) 'build\headless-lan-client')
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

Build the [patched native decoder](../README.md#opt-in-clear-audio-for-p25-phase-1-iq-replay) and append `-ClearAudio` to the smoke command. To run the Rust receiver and decoder in WSL with the bridge and Chrome on Windows, also pass `-ReceiverDistro RadioFoundry-Build` and point `-Runner` and `-Decoder` at the Linux executables in the mounted workspace. Make the decoder's native runtime libraries available inside that distro. In `-Interactive -ClearAudio`, use `issue-audio` to grant `live.view` and `audio.listen` for one device. The ordinary `issue` still grants only `live.view`.

For the workstation build paths used by the WSL/Chrome smoke, the joint test command is below. If the native libraries are in a private dependency directory, export its Linux `LD_LIBRARY_PATH` through `WSLENV` in this PowerShell session before running it.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File server\lan\verify-windows.ps1 `
  -Bridge build\headless-lan-bridge.exe `
  -Runner build\headless-target-linux\release\dsdweb-headless `
  -Decoder build\native-clear-linux\apps\dsd-cli\dsd-neo `
  -Fixtures build\dsd-neo-native-dev\tests\fixtures\iq `
  -App build\headless-lan-client -ReceiverDistro RadioFoundry-Build -ClearAudio -Interactive
```

In Chrome, open the invite, click **Enable audio** if shown, then run `replay`. The clear P25 Phase 1 fixture plays through the app's normal Opus track. Run `revoke` while audio is playing to close the session and discard pending audio; the client must get a new grant to listen again. For a short fixture, automate both actions with the smoke command. It checks the negotiated Opus codec, non-silent samples in the client's playback graph, absence of media on the metadata-only grant, and unchanged audio counters after revocation and another replay. This is a production-shaped build of the unchanged web client on the same workstation.
