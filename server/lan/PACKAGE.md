# Portable DSDWeb headless host

The package is a foreground service: a Node launcher, the signed Remote v3 browser host shim, the HTTPS bridge, and separate Rust receiver and patched native decoder executables. It works without a display on Linux. Node 24 is required; Windows uses installed Chrome, and Linux uses the Chromium headless shell pinned by the bundled Playwright version. Install the browser and its OS libraries before running offline:

```sh
node node_modules/playwright/cli.js install chromium --only-shell
```

On Ubuntu 24.04 the browser needs its standard Chrome/Playwright shared libraries; on a clean system use Playwright's documented Chromium dependencies. The package is not an OS installer. Keep the `bin`, `lib` (Linux), `web`, and `node_modules` directories together. `SHA256SUMS` lists the staged files. `fixtures` contains generated clear DMR I/Q and its sidecar.

## Build from the repository

1. Install the frozen pnpm dependencies and build the [LAN web client](https://github.com/ilazim/DSDWeb/blob/headless-builds/server/lan/README.md#run-the-windows-compatibility-smoke). Use that build as-is for the package.
2. Build the [locked Rust receiver and pinned native decoder](https://github.com/ilazim/DSDWeb/blob/headless-builds/server/README.md#opt-in-clear-audio) for the target x86-64 platform. Build the native decoder with `DSD_ENABLE_RTLSDR=ON`, `DSD_REQUIRE_RTLSDR=ON`, and a staged runtime dependency directory. For a portable Linux build, add `CMAKE_SKIP_BUILD_RPATH=ON` and put the required native shared objects in the staging directory under their runtime names. On Windows stage the dependent DLLs alongside the decoder. Run the native smoke before assembly.
3. With Go 1.26, build `bridge/` using `go build -trimpath -o <output> .`. Use `GOARCH=amd64`, `CGO_ENABLED=0`, and `GOOS=windows` or `linux` if cross-building it.
4. From the repository root, run the assembler with the paths produced above. Use `windows-x64` and the three `.exe` inputs for Windows. The notice directory should contain the pinned native patch series and the notices for the native decoder and redistributed libraries. The assembler includes the bridge's Gorilla WebSocket notice. Keep the source revision, native dependency versions, and archive SHA-256 with the build receipt.

   ```sh
   node server/lan/package.mjs linux-x64 build/headless-linux-x64 \
     /path/to/dsdweb-headless /path/to/dsdweb-bridge /path/to/dsd-neo \
     /path/to/native-runtime build/headless-lan-client \
     build/dsd-neo-native-dev/tests/fixtures/iq /path/to/native-notices
   ```

   The output directory must be new. The assembler copies the native dependencies, built web client, synthetic fixture and pinned Playwright runtime. Node and the browser remain system prerequisites.

## Local configuration

Create a directory outside `web` writable only by the service account (mode `0700` on Linux, private user ACL on Windows). Inside it, create the private `state` directory with the same permissions. Create `replay.conf` beside the private `host.json`, replacing the paths with your extracted package paths:

```ini
decoder=/path/to/package/bin/dsd-neo
source=iq
input=/path/to/package/fixtures/dmr_voice_synth.iq.json
mode=dmr
timeout_seconds=15
```

On Windows the decoder ends in `.exe`. For reception use the named RTL-SDR settings from `server/README.md` in the source repository. The host never opens an input until the local `replay` or `receive` command. The Rust receiver enforces the configured timeout and the clear-audio rules.

Create a loopback-only certificate for the internal admin page. Its SPKI is scoped to the host browser's loopback connection; this is not the guest LAN certificate. For example, in your private directory with OpenSSL:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -keyout admin.key -out admin.pem
```

```json
{
  "receiverConfig": "replay.conf",
  "state": "state",
  "action": "replay",
  "clearAudio": true,
  "admin": "https://127.0.0.1:18877",
  "adminCertificate": "admin.pem",
  "adminKey": "admin.key",
  "endpoint": "https://127.0.0.1:18876"
}
```

Paths in `host.json` are relative to that file. With no `bind` the bridge is loopback only. For an authorized LAN, set `bind` to the host's explicit private IPv4 address and change `endpoint` to the exact externally reachable HTTPS origin with the appropriate port. Supply `certificate` (a PEM chain), `key` (its matching private key), and optionally `ca` (a PEM trust anchor for the local host's HTTPS check with a private CA). The certificate must name the endpoint hostname or IP. The guest independently validates the chain through its normal trust store. The existing signed offer and answer go through the HTTPS bridge; host-only requests are authenticated and the admin listener stays on `127.0.0.1`. Use a LAN path that also permits the peers' direct WebRTC media traffic; reachability of the HTTPS endpoint alone does not establish audio connectivity.

On a private LAN where direct UDP works but multicast DNS does not cross into the guest network, set `DSDWEB_LAN_NUMERIC_ICE=1` before running the packaged `serve` with an explicit `bind`. This makes the dedicated host browser advertise numeric ICE candidates to peers admitted for pairing. The candidates can disclose host interface addresses, and the guest must be able to reach the selected address over UDP. HTTPS validation and signed pairing are unchanged. Leave it unset on LANs where the default multicast DNS candidates work.

## Foreground service and commands

Run `node receiver-host.mjs serve /private/host.json` as the intended service account. The process prints a readiness line, then remains in the foreground. Use a new, empty private `state` directory; a lock prevents a second service from using the same directory. The host browser's pairing identity and memberships are session-scoped, so a restart requires a fresh invite. A saved device can reconnect while that service instance is running until its grant is revoked. Omitting `clearAudio` or setting it to `false` selects telemetry only; `issue` always issues a view-only invite. With `clearAudio: true`, `issue-audio` grants clear listening to one device, without recording or controls.

From a separate local shell:

```sh
node receiver-host.mjs issue-audio /private/state
node receiver-host.mjs counts /private/state
node receiver-host.mjs replay /private/state
node receiver-host.mjs revoke /private/state
node receiver-host.mjs stop /private/state
```

Read `state/invite.key` into the clipboard without displaying it; paste it into the unchanged web or Android client's **Invite key or link** field. For a short synthetic replay, connect and enable browser audio before starting `replay`. The source operation waits for completion; run `stop` from a different shell if needed. A service manager can send SIGTERM on Linux; use the local `stop` command on Windows. Allow at least 20 seconds for cleanup. The launcher removes the invite, command files and lock on exit; it does not delete certificates supplied by the operator. Use a new private state directory after an ungraceful system shutdown. The CLI never prints media, private identifiers, or credentials.

## Check a separate browser network stack

Use the synthetic fixture and the local commands above. Open the bridge origin in the guest browser with normal TLS validation, pair, and reload the guest to check saved reconnect. Enable audio, run `replay` locally, and confirm playback and receiver Down at EOF. Run `revoke` and confirm that the connection closes and saved reconnect is refused. Run `stop` and verify that the bridge and admin listeners close.

The Linux acceptance used two WSL2 network namespaces joined by a veth pair, with no outside network link or forwarding. Chromium needed an interface with a default route in each namespace to gather direct WebRTC candidates. The guest resolved `receiver.test` through a private hosts file and trusted its matching certificate through a temporary browser trust database. This covers different virtual network stacks on one workstation. A separate Android test requires a certificate chain already trusted by the unchanged APK, plus a direct WebRTC route to the receiver.

For Android Remote 0.5.0, a CA installed only as a user certificate is insufficient. The disposable API 35 emulator test used a temporary system trust anchor for the private HTTPS origin and the numeric ICE opt-in for direct UDP to the Windows host. This setup did not require modifying the release APK or trusting the test CA on a physical device.
