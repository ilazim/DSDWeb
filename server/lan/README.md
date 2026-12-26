# Local LAN compatibility host

This test launcher connects the Rust receiver to DSDWeb's existing `HostService` and LAN mailbox adapter. A dedicated headless Chrome profile provides WebRTC and uses the existing browser identity and membership stores. The Go bridge serves the unchanged web application and exchanges signed offers and answers over HTTPS. The client then uses the normal signed Remote v3 session on ordered `live` and unordered `spectrum` data channels. The Rust CLI still starts, supervises, and reaps the decoder.

The test launcher only binds loopback, launches clear I/Q replay, and issues an expiring one-device unified invite with `live.view` only. It forwards receiver health and the decoder's system readout through the existing role filter. Unknown call identities remain withheld. It sends no media, spectrum data, history, or receiver-control permissions. It does not add a route to the public application or a second invite format.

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

This checks a production-shaped build of the unchanged web client. It does not certify the released Android artifact or access from a second physical LAN device. Authorized audio needs a native per-frame call identity and an unambiguous clear-audio verdict; mixed PCM remains local to the receiver.
