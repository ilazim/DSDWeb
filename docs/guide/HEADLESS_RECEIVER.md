# Run a headless DSDWeb receiver

**Testing prerelease. Strictly for testing purposes. Functionality is not guaranteed.**

The headless receiver runs native dsd-neo with a Node launcher, a sandboxed Chromium session for WebRTC, and a local HTTPS pairing bridge. There is no desktop receiver tab to manage. The operator starts reception or replay from a trusted local shell; invited listeners use the regular web **Remote** client or [DSDWeb Remote for Android](ANDROID.md).

## Choose a build

The [headless receiver prerelease](https://github.com/ilazim/DSDWeb/releases/tag/headless-v0.1.0-preview) provides Windows and Linux x64 archives and SHA-256 checksums for testing. The receiver runs separately from the hosted web app; the published Android preview is a client. See the [third-party notices](../../THIRD_PARTY_NOTICES.md) and [source inventory](../../server/lan/source-evidence.md) for the bundled dependencies and open review items.

| Prerelease archive | Runtime prerequisites | Start and stop |
| --- | --- | --- |
| **Windows x64** ([`92d8069` package instructions](https://github.com/ilazim/DSDWeb/blob/92d80699b27d8747c677462fbaafef57192d4624/server/lan/PACKAGE.md#windows-after-sign-in)) | Supported Windows 11 x64, Node 24 x64, current Google Chrome installed for all users. | Sign in as the standard account that owns the receiver. Start `receiver-host.mjs serve` manually in PowerShell and leave it running while signed in. Use the local `stop` command before signing out or updating. |
| **Linux x64** ([`768e170` package instructions](https://github.com/ilazim/DSDWeb/blob/768e170bb7aa57b9a990c232a7daca67bee4202e/server/lan/PACKAGE.md#linux-systemd)) | Ubuntu 24.04 x86-64 is the reference, with Node 24 x64, the pinned Playwright Chromium browser and its OS libraries. The sandbox must work under the dedicated unprivileged service account. | Use the supplied systemd unit. Check for `Headless HTTPS host ready.` and a successful local `counts` response. Enable the unit at boot only after a local check; boot starts the host, and the operator still starts each decode. |

The portable archive contains the Rust receiver, patched native decoder, bridge, web client and synthetic DMR I/Q fixture. Node and the browser are separate runtime requirements. Rust 1.74 or later is needed to build the receiver. To build from the prerelease source, check out the Git tag and initialize its submodules; GitHub's automatic source archives omit submodule contents. Follow the [portable package instructions](../../server/lan/PACKAGE.md) for the locked source build, archive verification and platform setup. See the [native decoder and Rust build instructions](../../server/README.md) for pinned dependencies.

## Set up LAN and play a first call

1. Follow [Local configuration](../../server/lan/PACKAGE.md#local-configuration). Keep the config, private state and TLS keys outside the served web directory. Leave the admin interface on loopback. For LAN clients, configure a reachable private bind address and exact HTTPS origin with a matching certificate that the clients already trust. The local network must allow direct WebRTC media between the devices. On a LAN where these paths already work, no router changes, WAN port forwarding, hosted registration or TURN configuration are required.
2. Start the server with a `replay` configuration using the bundled synthetic DMR I/Q fixture. Set `"clearAudio": true` and wait for readiness. From a second local shell under the receiver account, use `node receiver-host.mjs issue-audio <state>` to issue a single-device view-and-listen invite. Use `issue` for view-only access. The invite key is written to `invite.key` in the state directory; share it privately and avoid displaying it in logs or shell output.
3. In a supported stock browser such as Chrome or Edge, open the bridge-served app and paste the key into **Remote**. In the unchanged Android preview, paste the key into the native app. Neither client needs a DSDWeb account. Connect before starting the short replay and select **Enable audio** in the browser if prompted.
4. Run `node receiver-host.mjs replay <state>` locally. Confirm audible playback and that the receiver goes Down when the replay ends. For reception, configure a supported named RTL-SDR and bounded `receive` action, then start it locally with `node receiver-host.mjs receive <state>`. Clear live audio uses the patched decoder and the configured fixed DMR color code and talkgroup. See the [named RTL-SDR instructions](../../server/README.md#opt-in-clear-audio) for that scope.

The headless CLI manages one active grant for one device at a time. Its audio grant allows clear listening and live data, with no guest controls or recording permission. To replace a grant or disconnect its device, use `revoke <state>` locally before issuing another. The browser host's **Share** controls and phone Owner invite flow apply to [browser receiver sharing](RECEIVER_SHARING.md#set-and-remove-access).

## Keep saved access through restarts

Keep the receiver's private `chromium-profile/` and `host-profile.json` together under the same account, with the same admin and bridge HTTPS origins. For hosted access, also retain the matching project, registration and private owner credential. Stop cleanly before updates. A restart or TLS certificate renewal at the same origins preserves grants and revocations; restoring an older backup can restore access revoked since it was taken. If the bound profile or origins cannot be kept, initialize new private state and pair again. The client should also keep its original app origin and browser profile or Android installation.

After a Windows hard crash, recover manually: verify that the former launcher, Chromium, bridge, receiver and decoder have stopped, then remove only an abandoned `host.lock` before restarting. Leave `host.guard`, the profile and the binding in place. Linux systemd can recover a verifiably abandoned lock for the same unit under the conditions documented in the [systemd runbook](../../server/lan/PACKAGE.md#linux-systemd). For other locks, follow the [manual recovery instructions](../../server/lan/PACKAGE.md#foreground-service-and-commands).

## Add hosted Internet signaling

Hosted signaling is opt-in. First start the receiver with LAN-only settings to initialize its identity, then stop it and [provision that identity explicitly](../../server/lan/provision-hosted.md). Configure the [hosted integration](../../server/lan/hosted-integration.md) for the same mailbox project already configured in the guest web app. Keep the owner credential in a private file. `routes <state>` checks LAN and hosted readiness separately. `issue-dual <state>` and `issue-dual-audio <state>` issue one permission-bound key with both routes when both are ready; `issue` and `issue-audio` remain LAN-only. Choose where to redeem the one-device grant: paste the key into **Remote** in the configured guest app for off-site access, or use the bridge-served app for an offline LAN join.

The hosted mailbox exchanges connection details. Receiver media is direct-only and needs working peer-to-peer UDP; a successful invite or signaling exchange does not prove audio can pass. Restrictive NAT or CGNAT can prevent off-site playback. On Linux, the default is the pinned Chromium headless shell. For a deployment that needs a managed WebRTC UDP port, install the full pinned browser with `node node_modules/playwright/cli.js install chromium --no-shell` and set `"browserChannel": "chromium"` in `host.json`. It runs headlessly, keeps the same profile, and still requires the sandbox. See [Linux full browser for managed WebRTC ports](https://github.com/ilazim/DSDWeb/blob/768e170bb7aa57b9a990c232a7daca67bee4202e/server/lan/PACKAGE.md#linux-full-browser-for-managed-webrtc-ports) for staging and policy details.

## What has been verified

- **Android LAN:** The unchanged Android Remote 0.5.0 APK paired with a Windows headless receiver on a LAN. The API 35 emulator trusted the LAN HTTPS certificate through its system trust store; a user-installed CA alone is insufficient for this APK. This was LAN acceptance, not Android WAN or physical-device qualification.
- **Browser WAN:** In the first successful off-site browser check, Linux x64 `768e170` delivered non-silent synthetic DMR on **Live** through a temporary single UDP port forward with TURN off. A separate **Listen** crash on the test VM remains unresolved. Windows WAN playback is unverified.

[Receiver sharing](RECEIVER_SHARING.md) · [Android pairing](ANDROID.md#join-over-internet-or-offline-lan) · [Troubleshooting](TROUBLESHOOTING.md#an-invite-doesnt-connect)
