# Portable DSDWeb headless receiver

**Testing prerelease. Strictly for testing purposes. Functionality is not guaranteed.** See the [headless receiver guide](https://github.com/ilazim/DSDWeb/blob/main/docs/guide/HEADLESS_RECEIVER.md) for the x64 platform and playback verification scope. This runbook covers building and operating the package.

The package contains a foreground Node launcher, the signed Remote v3 browser host shim, the HTTPS bridge, and separate Rust receiver and patched native decoder executables. Use Node 24 x64. Windows uses machine-wide Google Chrome; Linux defaults to the Chromium headless shell pinned by the bundled Playwright version. For a foreground Linux run, provision the browser and its OS libraries before going offline:

```sh
node node_modules/playwright/cli.js install chromium --only-shell
```

The reference Linux target is Ubuntu 24.04 x86-64 with the standard Playwright Chromium shared libraries. For Windows use a supported x64 version of Windows 11 with current Chrome installed for all users. Use [Windows after sign-in](#windows-after-sign-in) or [Linux systemd](#linux-systemd). Keep `bin`, `lib` (Linux), `web`, `fixtures`, `node_modules` and the top-level launcher files together. `fixtures` contains generated clear DMR I/Q and its sidecar. Start reception or replay with its local command after the host is ready.

The packaged host requires Chromium's sandbox and stops before readiness if the browser cannot launch with it. Run Linux hosts as a dedicated unprivileged account on a system whose kernel and security policy allow the browser's namespace sandbox under the same account and service restrictions. Use the Windows Chrome sandbox on a supported Windows installation. The launcher does not retry with the sandbox disabled. If the first launch fails and leaves a Chromium directory without a profile binding, retry with a fresh private state directory; keep any existing bound profile intact.

### Linux full browser for managed WebRTC ports

Set `"browserChannel": "chromium"` in the Linux `host.json` to run the full pinned browser in headless mode. Install it with the package's own Playwright CLI before starting the host:

```sh
node node_modules/playwright/cli.js install chromium --no-shell
```

For systemd, use the same `PLAYWRIGHT_BROWSERS_PATH` and staging procedure described below, with `--no-shell` for the full browser. The setting keeps the same receiver profile and requires the sandbox. A missing full browser fails startup. Omit `browserChannel` to use the headless shell.

On the reference Linux x64 target, Playwright's `chromium` channel installs **Google Chrome for Testing**. It reads managed JSON policies from [`/etc/opt/chrome_for_testing/policies/managed/`](https://github.com/chromium/chromium/blob/145.0.7632.6/components/policy/core/common/policy_paths.cc#L14-L22); the headless shell does not apply `WebRtcUdpPortRange`. On a dedicated host, an administrator can set `{"WebRtcUdpPortRange":"55000-55000"}` there to restrict WebRTC to one free local UDP port. The policy affects full Chrome for Testing on the machine. Restart the receiver after policy changes. The launcher does not install browser policies.

To diagnose a direct hosted connection, verify the policy in `chrome://policy` and the renderer sandbox in `chrome://sandbox` using the same full browser build and account. Confirm the actual receiver's local UDP port and the public address and port advertised in its ICE candidate; STUN reports the address and port assigned by NAT, which may differ from the local bind. Use the selected UDP pair and successful signed guest playback to verify the path.

## Build from the repository

1. Check out the exact DSDWeb source revision, initialize its pinned submodules (`git submodule update --init --recursive`), and run `corepack pnpm install --frozen-lockfile` and `corepack pnpm build:engine`. This builds the decoder and the channelizer kernel with the pinned Emscripten toolchain. If the matching decoder artifacts are already staged, `corepack pnpm --filter @dsdweb/channelizer build:kernel` builds just the channelizer. Build the [LAN web client](https://github.com/ilazim/DSDWeb/blob/headless-builds/server/lan/README.md#run-the-windows-compatibility-smoke) with the documented LAN-only Vite flags into an empty output directory. Use that build as-is; the assembler checks for both decoder modules, their Wasm files, and the emitted channelizer worker and the kernel it references.
2. Build the [locked Rust receiver and pinned native decoder](https://github.com/ilazim/DSDWeb/blob/headless-builds/server/README.md#opt-in-clear-audio) for the target x86-64 platform. Use the native instructions at the selected revision and apply `server/patches/dsd-neo/*.patch` in filename order. Switch the decoder's `DSD_ENABLE_RTLSDR` and `DSD_REQUIRE_RTLSDR` to `ON` for a live-capable package. For Linux, add `CMAKE_SKIP_BUILD_RPATH=ON`; inspect the resulting dependency closure with `LD_LIBRARY_PATH="$runtime" ldd /path/to/dsd-neo`, and stage the private shared objects under their runtime names (SONAMEs). On Windows, use `dumpbin /DEPENDENTS` or `objdump -p` on the executables and staged DLLs to check the native dependency closure; do not copy system DLLs. Run the native smoke before assembly.
3. Build from `bridge/` with Go 1.26, `GOARCH=amd64`, `CGO_ENABLED=0`, and `GOOS=windows` or `linux`. After populating the module cache via `go mod download`, use `GOTOOLCHAIN=local GOPROXY=off go build -mod=readonly -trimpath -o <output> .` (set each environment variable via `$env:` on Windows). Keep the Go toolchain's `LICENSE` with the distribution notices.
4. Prepare the receipt and notices below. From the repository root, assemble the package. The output directory must be new and its parent must already exist. Use `windows-x64` and the three `.exe` inputs for Windows.

   ```sh
   node server/lan/package.mjs linux-x64 build/headless-linux-x64 \
     /path/to/dsdweb-headless /path/to/dsdweb-bridge /path/to/dsd-neo \
     /path/to/native-runtime build/headless-lan-client \
     build/dsd-neo-native-dev/tests/fixtures/iq /path/to/native-notices
   ```

### Receipt, notices and archive checks

Put `BUILD-RECEIPT.txt` in the last input directory (`native-notices` above), alongside the pinned native decoder's `LICENSE`, `THIRD_PARTY.md`, `LICENSES/`, the synthetic DMR fixture's attribution if present, and the notices for **each** staged runtime library and linked dependency (including the Go runtime and Cargo dependencies). For Debian/Ubuntu packages, use the copyright file from the exact `.deb`; for Windows, use the license/notice from the matching dependency distribution or source. The assembler adds DSDWeb's `THIRD_PARTY_NOTICES.md`, its `LICENSES/`, the exact native patch series and Playwright's bundled notices. See the [source and redistribution evidence inventory](source-evidence.md) and `licenses/THIRD_PARTY_NOTICES.md`. Source pins and notices are evidence for a review; prepare the corresponding source and any other required materials for the exact binaries before distributing them.

Start the receipt from the source checkout with these commands (or capture the same output in PowerShell):

```sh
git status --short
git rev-parse HEAD
git submodule status --recursive
git -C build/dsd-neo-native-dev rev-parse HEAD
sha256sum server/patches/dsd-neo/*.patch server/Cargo.lock bridge/go.sum pnpm-lock.yaml
node --version
corepack pnpm --version
cargo --version
rustc -vV
go version
cmake --version
```

Use a clean source tree for a release. Add the target OS/architecture, compiler and linker versions, CMake options and toolchain, native CI pins used, the runtime dependency filenames, exact package versions or source commits, and SHA-256 of the downloaded build inputs. Record the Node and browser versions qualified on the target. Keep this receipt unchanged when rechecking an existing archive. The assembler's `SHA256SUMS` covers the receipt, staged binaries, notices and service templates. Publish the archive SHA-256 separately through your release channel. Before unpacking a received archive, compare it to that independently obtained value with `sha256sum -c` (if you have the published `.sha256` file) or `Get-FileHash -Algorithm SHA256`. Then check the unpacked files. The in-package manifest alone does not authenticate the archive.

On Linux (GNU tar and coreutils, from the repository root):

```sh
set -o pipefail
revision=$(git rev-parse HEAD)
name=headless-linux-x64
test -x "build/$name/bin/dsd-neo"
tar --sort=name --format=gnu --mtime="@$(git show -s --format=%ct "$revision")" \
  --owner=0 --group=0 --numeric-owner --mode='a=rX,u+w' -C build -cf - "$name" \
  | gzip -n > "build/$name.tar.gz"
(cd build && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256" && sha256sum -c "$name.tar.gz.sha256")
check=$(mktemp -d)
tar -xzf "build/$name.tar.gz" -C "$check"
(cd "$check/$name" && sha256sum --strict -c SHA256SUMS && \
  test -x bin/dsd-neo && test -x bin/dsdweb-headless && test -x bin/dsdweb-bridge)
```

On Windows (Windows PowerShell, from the repository root):

```powershell
$Name = 'headless-windows-x64'
$Archive = Join-Path (Resolve-Path build).Path "$Name.zip"
tar.exe -a -cf $Archive -C build $Name
if ($LASTEXITCODE) { throw 'Unable to create the ZIP archive.' }
Get-FileHash -Algorithm SHA256 $Archive
$Check = Join-Path $env:TEMP ('DSDWeb-' + [guid]::NewGuid())
Expand-Archive -LiteralPath $Archive -DestinationPath $Check
$Unpacked = Join-Path $Check $Name
foreach ($Line in Get-Content -LiteralPath (Join-Path $Unpacked 'SHA256SUMS')) {
    $Hash, $File = $Line -split '  ', 2
    if ((Get-FileHash -LiteralPath (Join-Path $Unpacked $File) -Algorithm SHA256).Hash -ne $Hash) {
        throw "File checksum mismatch: $File"
    }
}
```

Keep the completed receipt and published archive hash together. Treat Windows ZIPs made at different times as separate artifacts and check their extracted manifests. Run the relevant service definition check below against files from the verified extraction before installing it.

## Local configuration

Create a directory outside `web` writable only by the service account (mode `0700` on Linux, private user ACL on Windows). Inside it, create the private `state` directory with the same permissions. Create `replay.conf` beside the private `host.json`, replacing the paths with your extracted package paths:

```ini
decoder=/path/to/package/bin/dsd-neo
source=iq
input=/path/to/package/fixtures/dmr_voice_synth.iq.json
mode=dmr
timeout_seconds=15
```

On Windows the decoder ends in `.exe`. For live reception, use `action: "receive"` with the [named RTL-SDR configuration](https://github.com/ilazim/DSDWeb/blob/headless-builds/server/README.md#receive-with-a-named-rtl-sdr) and set an explicit `timeout_seconds` for a bounded receive session. Start the radio with the local `receive` command. The Rust receiver enforces the configured timeout and the clear-audio rules.

Create a loopback-only certificate for the internal admin page. Its SPKI is scoped to the host browser's loopback connection; this is not the guest LAN certificate. For example, in your private directory with OpenSSL:

```sh
umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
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

Run `node receiver-host.mjs serve /private/host.json` as the intended service account. The process prints a readiness line, then remains in the foreground. Create an empty private `state` directory for the first start; a lock prevents concurrent launches in the same directory. Keep `state/chromium-profile/` and `state/host-profile.json` together when restarting or upgrading. They bind the signed receiver identity and local pairing database to the exact admin and bridge HTTPS origins. Renewing a TLS certificate for the same origins does not change pairing. If the configured origins change or the matching profile and binding cannot be recovered, provision a new private state directory and pair again. An older profile backup can contain grants revoked after the backup was made.

Omitting `clearAudio` or setting it to `false` selects telemetry only, including for a previously issued audio grant. `issue` always issues a view-only invite. With `clearAudio: true`, `issue-audio` grants clear listening to one device, without recording or controls. A restart does not spend or revoke the existing invite. To replace an active grant, use `revoke` before issuing a new one.

From a separate local shell:

```sh
node receiver-host.mjs issue-audio /private/state
node receiver-host.mjs counts /private/state
node receiver-host.mjs replay /private/state
node receiver-host.mjs revoke /private/state
node receiver-host.mjs stop /private/state
```

Read `state/invite.key` into the clipboard without displaying it; paste it into the unchanged web or Android client's **Invite key or link** field. This temporary export is removed at shutdown; the grant and its one-use status remain in the private profile until expiry or explicit revocation. For a short synthetic replay, connect and enable browser audio before starting `replay`. The source operation waits for completion; run `stop` from a different shell if needed. A service manager can send SIGTERM on Linux; use the local `stop` command on Windows. Allow at least 25 seconds for cleanup. The launcher removes temporary command files and its lock on a clean exit. If an abnormal or forced exit leaves `host.lock` behind and automatic recovery does not apply, disable restart, verify that the former launcher, browser, bridge, receiver and decoder have all stopped, then remove only the stale `host.lock` and retry. Do not delete `host.guard`, `host-profile.json`, or `chromium-profile/`. The CLI never prints media, private identifiers, or credentials.

## Linux systemd

Use Ubuntu 24.04 x86-64 (systemd 255, cgroup v2) as the reference deployment for the unit. Before installation, validate it against the verified extracted package and Node tree. Run the following with absolute `$Package` and `$NodeTree` paths:

```sh
check=$(mktemp -d)
sed -e "s|/opt/dsdweb-receiver/runtime/bin/node|\"$NodeTree/bin/node\"|" \
  -e "s|/opt/dsdweb-receiver/package/receiver-host.mjs|\"$Package/receiver-host.mjs\"|" \
  "$Package/service/dsdweb-receiver.service" > "$check/dsdweb-receiver.service"
systemd-analyze --man=no verify "$check/dsdweb-receiver.service"
sed "s|/opt/dsdweb-receiver/package|$Package|g" "$Package/service/replay.conf.example" > "$check/replay.conf"
LD_LIBRARY_PATH="$Package/lib" "$Package/bin/dsdweb-headless" check --config "$check/replay.conf"
```

These checks do not start a service, a browser or a radio. For installation on the intended receiver, keep Node, the browser and the package local to `/opt/dsdweb-receiver`. Use a dedicated unprivileged `dsdweb` system user and group with no login shell or supplementary groups. Keep executables and browser files root-owned and readable/executable by the service account. For a fresh installation, with `$BrowserTree` pointing to the verified browser directory prepared below:

```sh
sudo groupadd --system dsdweb
sudo useradd --system --gid dsdweb --no-create-home --home-dir /var/lib/dsdweb-receiver \
  --shell /usr/sbin/nologin dsdweb
sudo install -d -m 0755 /opt/dsdweb-receiver
sudo cp -a --no-preserve=ownership "$Package" /opt/dsdweb-receiver/package
sudo cp -a --no-preserve=ownership "$NodeTree" /opt/dsdweb-receiver/runtime
sudo cp -a --no-preserve=ownership "$BrowserTree" /opt/dsdweb-receiver/browsers
sudo chmod -R a+rX,go-w /opt/dsdweb-receiver
```

`$NodeTree` is a verified Node 24 x64 distribution tree containing `bin/node`. Prepare `$BrowserTree` on a connected build/provisioning machine with `PLAYWRIGHT_BROWSERS_PATH="$BrowserTree" "$NodeTree/bin/node" "$Package/node_modules/playwright/cli.js" install chromium --only-shell`, using absolute paths and the Playwright bundled with this package. For `"browserChannel": "chromium"`, use `--no-shell` instead. The destination also needs Chromium's Ubuntu 24.04 runtime libraries. No `sudo npm install` or globally installed Playwright is required.

Install the supplied loopback-only templates and your loopback certificate and key from [Local configuration](#local-configuration). The following never copies private files into the package:

```sh
sudo install -d -o root -g dsdweb -m 0750 /etc/dsdweb-receiver
sudo install -o root -g dsdweb -m 0640 "$Package/service/host.json.example" /etc/dsdweb-receiver/host.json
sudo install -o root -g dsdweb -m 0640 "$Package/service/replay.conf.example" /etc/dsdweb-receiver/replay.conf
sudo install -o root -g dsdweb -m 0640 /private/admin.pem /private/admin.key /etc/dsdweb-receiver/
sudo install -m 0644 "$Package/service/dsdweb-receiver.service" /etc/systemd/system/dsdweb-receiver.service
sudo systemd-analyze verify /etc/systemd/system/dsdweb-receiver.service
sudo systemctl daemon-reload
sudo systemctl start dsdweb-receiver.service
sudo journalctl -u dsdweb-receiver.service -n 20 --no-pager
```

Wait for `Headless HTTPS host ready.` Service start alone only confirms that Node was executed. `StateDirectory` creates and owns `/var/lib/dsdweb-receiver` with mode `0700` and keeps it across restarts. For mailbox commands, use the service account, for example:

```sh
sudo -u dsdweb /opt/dsdweb-receiver/runtime/bin/node \
  /opt/dsdweb-receiver/package/receiver-host.mjs counts /var/lib/dsdweb-receiver
sudo systemctl stop dsdweb-receiver.service
# Only after local smoke, if startup at boot is wanted:
sudo systemctl enable --now dsdweb-receiver.service
```

The unit sends SIGTERM to the launcher and allows 25 seconds for cleanup before killing remaining processes in the unit cgroup. Failures restart after 10 seconds, limited to five starts in five minutes. With the supplied unit on cgroup v2, the unprivileged launcher uses `/usr/bin/flock` and a permanent `host.guard` file in private local state. It can replace an abandoned `host.lock` only for the same machine and systemd unit, after the kernel reports that the new main process is alone in the unit cgroup and there are no child cgroups. Keep `Delegate=no`, `NoNewPrivileges=yes`, `SendSIGKILL=yes`, and `KillMode=mixed` (or `control-group`), and run Node directly as the unit's main process in `system.slice`. Do not share the state filesystem across machines or launch service executables outside the unit. Foreground, older unmarked, or unverifiable locks still require manual recovery. To recover after fixing a configuration issue, use `sudo systemctl reset-failed dsdweb-receiver.service` and start it again. Stop and disable with `sudo systemctl disable --now dsdweb-receiver.service` before updating the package or removing the unit. Preserve the private state and configuration for upgrades; remove the unit and any installed drop-in and run `sudo systemctl daemon-reload` when uninstalling.

### Optional local Linux RTL-SDR access

Use this only with a locally supported **libusb RTL-SDR build**, a uniquely identified dongle, and systemd device filtering on cgroup v2. Replay needs neither file. While stopped, inspect the authorized USB node with `udevadm info --attribute-walk --name=/dev/bus/usb/BBB/DDD`. Confirm `idVendor`, `idProduct`, and `serial` on the **same `usb_device`**. The example is for the supported `0bda:2838` RTL2832U class; match the actual device and use the same exact serial in `receiver.conf`. Do not apply the example to ambiguous serials or unknown devices.

1. Copy `service/72-dsdweb-receiver.rules.example` to a scratch `72-dsdweb-receiver.rules`, replace `REPLACE_WITH_VERIFIED_SERIAL` with a literal serial (the example assumes letters, digits, dots, underscores or hyphens), set mode `0644`, and validate it with `udevadm verify --resolve-names=never 72-dsdweb-receiver.rules`. Install only that rule as root in `/etc/udev/rules.d/` (mode `0644`). It grants the dedicated group read/write to the matched device and names `/dev/dsdweb_receiver_rtl` for systemd. If another existing local rule or ACL also grants access, audit that policy independently.
2. Install `service/rtl-usb.conf` as `/etc/systemd/system/dsdweb-receiver.service.d/rtl-usb.conf` (mode `0644`). It opens only the named device in the service cgroup, in addition to systemd's standard pseudo devices. Do not add membership in `plugdev` or grant the unit all USB device nodes.
3. Run `sudo udevadm control --reload`, reconnect only the authorized dongle, and verify `stat -Lc '%a %G %t:%T' /dev/dsdweb_receiver_rtl` shows mode `660`, group `dsdweb` and the expected device. `systemctl status dev-dsdweb_receiver_rtl.device` must report the device active. The drop-in binds the host to this device: after unplugging it, reconnect and start the service again. Remove the drop-in to run the host with no dongle attached.
4. Set the host to `action: "receive"` with the corresponding bounded, named configuration. Run `sudo systemctl daemon-reload` and start the host, then use the local `receive` command only when reception is wanted. A system policy, incompatible USB backend or kernel driver claiming the device can still prevent access. When removing the integration, stop the service, remove its drop-in and udev rule, reload both managers, and reconnect the dongle so the remaining policy takes effect.

## Windows after sign-in

Sign in using the standard Windows account that will own the receiver state. Keep the extracted package, verified Node 24 x64 runtime, and private configuration in local directories. Follow [Local configuration](#local-configuration) for the initial synthetic replay, and keep its config, TLS key and state accessible only to this account, Administrators and SYSTEM.

From PowerShell, with `$Node` set to the absolute path to `node.exe`, `$Package` to the extracted package, and `$Config` and `$State` to the private `host.json` and its state directory:

```powershell
& $Node "$Package\receiver-host.mjs" serve $Config
```

Keep that process running while signed in. After `Headless HTTPS host ready.`, use a second PowerShell window under the same account to confirm readiness and stop the receiver before signing out or updating:

```powershell
& $Node "$Package\receiver-host.mjs" counts $State
# When ready to shut down:
& $Node "$Package\receiver-host.mjs" stop $State
```

Reuse the same private state and HTTPS origins to preserve saved access. After a crash, follow the [stale-lock recovery instructions](#foreground-service-and-commands) before relaunching.

## Windows Task Scheduler

This optional recipe is for deployments that specifically need a boot-start scheduled task. It uses a dedicated **standard local account**, whether that account is logged on or not. It does not install a Service Control Manager service. Task Scheduler **End**, forced machine shutdown, and crashes may bypass launcher cleanup. Use the mailbox stop below for planned shutdown or maintenance. Qualify noninteractive Chrome startup and shutdown on the target before using this recipe; offline definition validation does not exercise Session 0 or account policies.

On the target, provision a standard local account (for example `dsdweb`), with permission to **Log on as a batch job** and no administrator membership. Install current Google Chrome for all users; use a trusted Node 24 x64 `node.exe` from a verified distribution. From an elevated Windows PowerShell, lay down the package and runtime under a freshly created root, after restricting access. Adapt these paths consistently if Windows is on another drive:

```powershell
$Account = "$env:COMPUTERNAME\dsdweb"
$Root = 'C:\ProgramData\DSDWeb'
New-Item -ItemType Directory -Path $Root -ErrorAction Stop | Out-Null
icacls.exe $Root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "$($Account):(OI)(CI)RX"
if ($LASTEXITCODE) { throw 'Could not apply the installation ACL.' }
$Private = Join-Path $Root 'private'
$State = Join-Path $Private 'state'
$Runtime = Join-Path $Root 'runtime'
New-Item -ItemType Directory -Path $Private,$State,$Runtime -ErrorAction Stop | Out-Null
icacls.exe $State /grant:r "$($Account):(OI)(CI)M"
if ($LASTEXITCODE) { throw 'Could not apply the state ACL.' }
Copy-Item -LiteralPath $Unpacked -Destination (Join-Path $Root 'package') -Recurse -ErrorAction Stop
Copy-Item -LiteralPath $VerifiedNodeExe -Destination $Runtime -ErrorAction Stop
$Package = Join-Path $Root 'package'
$Node = Join-Path $Runtime 'node.exe'
$Config = Join-Path $Private 'host.json'
Copy-Item -LiteralPath "$Package\service\host.json.example" -Destination $Config -ErrorAction Stop
Copy-Item -LiteralPath "$Package\service\replay.conf.example" -Destination "$Private\replay.conf" -ErrorAction Stop
```

`$Unpacked` is the verified package directory; `$VerifiedNodeExe` is the path to the verified `node.exe`. The SIDs above are SYSTEM and local Administrators. Copy, rather than move, files into these directories so the new files inherit the destination ACL; use `icacls.exe` to confirm the permissions before registering. The service account needs modify access only to `private\state`, and read access to the config and its TLS files. With trusted OpenSSL or your own provisioning tool, create `admin.pem` and `admin.key` in `private` using the loopback certificate settings above. The initial configuration is loopback-only, manual synthetic replay with telemetry. Use the previous [Local configuration](#local-configuration) section to configure your authorized LAN separately.

Validate the task definition with no registration, account creation, credential or execution:

```powershell
$Task = & "$Package\service\New-ReceiverTask.ps1" -Account $Account -Node $Node -Package $Package -Config $Config
$Task.Actions | Format-List Execute,Arguments,WorkingDirectory
$Task.Principal | Format-List UserId,LogonType,RunLevel
$Task.Settings | Format-List MultipleInstances,ExecutionTimeLimit,RestartCount,RestartInterval
$Task.Triggers | Select-Object -ExpandProperty CimClass | Select-Object CimClassName
& "$Package\bin\dsdweb-headless.exe" check --config "$Private\replay.conf"
if ($LASTEXITCODE) { throw 'The replay configuration did not pass decoder preflight.' }
```

If the local PowerShell policy blocks the script, use a trusted, verified extraction and a one-session execution policy where permitted, or use the equivalent Task Scheduler settings from the script. Live reception requires a compatible local RTL-SDR driver and access for the dedicated account. The task does not provide or configure a driver.

On the target only, register it from an elevated shell with the dedicated account's credential. Task Scheduler stores the credential; keep it out of the files and command history. Re-register after a password change. The task uses one instance, no execution time limit, and up to three retries at one-minute intervals on failure. No radio starts at boot with the provided templates.

```powershell
$Name = 'DSDWeb Receiver'
$Credential = Get-Credential -UserName $Account -Message 'Dedicated receiver task account'
try {
    Register-ScheduledTask -TaskName $Name -InputObject $Task -User $Account `
        -Password ($Credential.GetNetworkCredential().Password) -ErrorAction Stop | Out-Null
} finally {
    Remove-Variable Credential
}
Start-ScheduledTask -TaskName $Name
```

Wait for `private\state\ready`, then use `& $Node "$Package\receiver-host.mjs" counts $State` to confirm it is current. Run the [local replay check](#check-a-separate-browser-network-stack) before testing a reboot with no user logged in. `Get-ScheduledTaskInfo -TaskName $Name` and the Task Scheduler Operational log can show launch failures. For a host startup error, run the same command in the foreground as the service account while the task is stopped to see its diagnostics.

For planned shutdown, update or removal, disable the task first to prevent new starts, then stop through the mailbox and verify the task exits and listeners close. If the host is still starting, wait for readiness or a startup failure before issuing the stop. Keep the config, certificates and pairing state across upgrades.

```powershell
Disable-ScheduledTask -TaskName $Name | Out-Null
& $Node "$Package\receiver-host.mjs" stop $State
if ($LASTEXITCODE) { throw 'The receiver did not complete its graceful stop.' }
Get-ScheduledTask -TaskName $Name | Select-Object TaskName,State
```

If the stop times out, inspect the registered action and its process tree from an elevated shell, and stop only that instance before touching its files. Task Scheduler does not give the launcher a process-containment guarantee it can verify after a crash; even a successful stop of the launcher does not prove that an orphaned descendant exited. The supplied task leaves stale locks for manual recovery. For unattended crash recovery on Windows, use a service wrapper that starts the launcher suspended, assigns it to a non-breakaway Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` before resuming it, and verifies the old job has zero active processes before retiring that instance's lock. A PID-only supervisor or Task Scheduler restart is insufficient. To uninstall, wait until the task is no longer running and the listeners are closed, then run `Unregister-ScheduledTask -TaskName $Name` before removing its account or deleting the install directory. Keep `private` in place if reinstalling; an intentional reset of pairing must also retire old client grants.

## Opt-in hosted signaling

The packaged host defaults to LAN. With the receiver stopped, follow [Provision a hosted receiver](provision-hosted.md) to register its existing identity explicitly. The command prints only the public receiver ID and host key. Configure the optional hosted route as described in [Opt-in hosted receiver integration](hosted-integration.md), and keep the [owner credential file](hosted-mailbox.md) private.

Use `node receiver-host.mjs routes /private/state` to check LAN and hosted readiness separately. `issue-dual` and `issue-dual-audio` request both routes; the ordinary `issue` and `issue-audio` commands remain LAN-only. Hosted signaling is direct-only on the receiver. A connection over the internet still needs a reachable WebRTC path.

## Check a separate browser network stack

Use the synthetic fixture and the local commands above. Open the bridge origin in the guest browser with normal TLS validation, pair, and reload the guest to check saved reconnect. For an audio check, set `clearAudio: true` in the private host config before starting and pair using `issue-audio`. Enable audio, run `replay` locally, and confirm playback and receiver Down at EOF. Stop through the service manager or Windows mailbox and verify the bridge and admin listeners close. Restart with the same private state and origins and use the guest's saved receiver to reconnect. Run `revoke` and confirm that the connection closes and saved reconnect is refused, including after another host restart. This procedure exercises LAN signaling; the optional direct hosted route uses the same receiver profile and is described in [Opt-in hosted receiver integration](hosted-integration.md).

The Linux acceptance used two WSL2 network namespaces joined by a veth pair, with no outside network link or forwarding. Chromium needed an interface with a default route in each namespace to gather direct WebRTC candidates. The guest resolved `receiver.test` through a private hosts file and trusted its matching certificate through a temporary browser trust database. This covers different virtual network stacks on one workstation. A separate Android test requires a certificate chain already trusted by the unchanged APK, plus a direct WebRTC route to the receiver.

For Android Remote 0.5.0, a CA installed only as a user certificate is insufficient. The disposable API 35 emulator test used a temporary system trust anchor for the private HTTPS origin and the numeric ICE opt-in for direct UDP to the Windows host. This setup did not require modifying the release APK or trusting the test CA on a physical device.
