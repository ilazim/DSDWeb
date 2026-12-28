# DSDWeb Remote for Android

This native Kotlin and Jetpack Compose client listens to an existing DSDWeb browser receiver or a compatible [headless receiver](../../docs/guide/HEADLESS_RECEIVER.md). It runs on Android 8+ (API 26). The host handles decoding, admission and filtering. The Android client uses native WebRTC to play Opus and does not need a DSDWeb account.

## Build

Use JDK 17, Android SDK Platform 35 and Build Tools 35.0.0. Set `ANDROID_HOME` or put `sdk.dir` in `local.properties`, then run from `apps/android/`:

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

On Windows run `gradlew.bat` with the same arguments. The APK is `app/build/outputs/apk/debug/app-debug.apk`. Gradle 8.11.1 is pinned with a distribution checksum; Android Gradle Plugin is 8.9.2 and Kotlin is 2.1.21.

## Connect with one invite

1. Ask the receiver owner for a receiver invite (`dsdweb-invite2.`) with the access you need. Tap **Paste**, paste the key into the invite field, or use **Scan QR**. A complete unified invite starts connecting immediately. You can also share its HTTPS link to DSDWeb Remote from Android's share sheet. Apps can open `dsdweb://join#join=<key>` directly; the browser's canonical HTTPS link still opens the web app normally.
2. The app tries the signed HTTPS LAN bridge first when the invite includes one, then the configured Internet mailbox if the local route is unreachable. An explicit denial or invalid identity stops the attempt. **Cancel connection** stops an in-progress attempt. Android must trust the bridge certificate.
3. Choose the named receiver under **Saved access** to reconnect. Both routes use the same device identity and the same grant. The app keeps the hosted invite identifier and route details in authenticated app-private storage; private device keys stay in Android Keystore.

With a compatible browser host, a phone admitted using an explicit unified **Owner** invite can use **Share receiver invite** to request a new non-Owner invite from the running receiver. The receiver signs it and retains authority over issuance. Operator, Listener and custom roles do not inherit it. For a headless receiver, a local operator manages the one active view or audio grant. See [headless Android LAN acceptance](../../docs/guide/HEADLESS_RECEIVER.md#what-has-been-verified) for certificate trust and verification scope.

## Use an older Internet invite

1. In the browser receiver, enable Internet sharing and make an invite that allows account-free access and audio.
2. Use **Paste** or **Scan QR** to open the link or `token.hostKey` directly. If typing it into the field, tap **Start listening**. The camera permission is requested only when scanning.
3. Select the named Internet receiver under **Saved access**, or choose **Resume pending Internet invite** after an interrupted claim. The app keeps a per-invite device identity and reuses the same mailbox credential. The host can revoke or expire access.

A new older-format Internet claim in 0.5.0 requires the signed-claim mailbox migration and an online browser host that verifies the proof. Once the migration is applied, update older APKs to 0.5.0 to redeem new Internet invites. Install the same-signed update over the existing app to keep valid saved grants on the same service. Saved grants reconnect with their existing credentials, and LAN access is independent of this change.

The default build uses the same public Supabase URL and publishable key as [`apps/web/.env.production`](../web/.env.production). The link's origin is never used to choose a hosted API. A local fixture build can override `dsdwebInternetUrl` and `dsdwebInternetPublishableKey` using Gradle `-P` properties. Use only publishable credentials. Internet peers use direct WebRTC with STUN first; when the configured mailbox issues temporary TURN credentials, ICE can also use the advertised UDP and TLS relays. Production may have no relay for a receiver. A web host that can answer the mailbox may still be unreachable over WebRTC.

## Use an older LAN invite

1. Follow the [bridge LAN instructions](../../bridge/README.md#one-step-lan-invites), enable sharing in the receiver browser and create an invite that allows audio.
2. Use **Paste** or **Scan QR**. If the browser app is served separately from the bridge, enter the exact configured HTTPS origin in **Browser origin** and tap **Start listening**. Android must trust the bridge's HTTPS certificate.
3. Audio starts when the host allows it and Android grants audio focus. Playback can continue after leaving the activity. Use **Disconnect** to stop or select the named LAN receiver under **Saved access** to reconnect.

Both older invite formats retain their original saved access. The older LAN invite is not saved, and the older Internet invite token is removed from its encrypted record after a successful claim. The receiver controls live access, expiry, role and audio filtering.

**Live** shows the host-filtered system and current calls. **Listen** offers volume, bandwidth and receive selection; the playback strip offers mute. Choose **Full** bandwidth to receive plots when your role and receiver support them. **History** fetches authorised event pages. **Controls** respects the receiver's control lock. With a compatible preview host, changing the decoder mode or Simultaneous trunking requires the control lock, session permission, host opt-in and an idle receiver. These changes apply at the next explicit start. Simultaneous trunking requires a compatible RTL-SDR configuration and is separate from runtime trunk following. The media card shows authorised audible-call labels while unlocked and uses generic text on the lock screen. **Theme** offers System, Dark, Light, Green, Amber and Red; the default is Graphite Dark.

## Native dependency

`io.github.webrtc-sdk:android:150.7871.10` is pinned from Maven Central (AAR SHA-256 `a7fce0bd117e52e7dcf5f89a8a706ff4b7c03fb54f496fb404a03f87b215e343`). The [Android SDK release](https://github.com/webrtc-sdk/android/releases/tag/v150.7871.10) identifies the corresponding [pinned libwebrtc source](https://github.com/webrtc-sdk/webrtc/tree/45da21b2e48019b9b7c4ef158e73aad7cfb7793e) and [build release](https://github.com/webrtc-sdk/webrtc-build/releases/tag/m150.7871.10) for reviewing and updating it. The AAR declares API 21 minimum and contains `arm64-v8a`, `armeabi-v7a`, `x86_64`, and `x86`. Both 64-bit native libraries have 16 KiB ELF load alignment. The artifact declares [BSD-3-Clause](LICENSES/WebRTC-BSD-3-Clause.txt) for WebRTC; the SDK packaging repository is [MIT](LICENSES/WebRTC-SDK-MIT.txt).

Scanning uses [AndroidX CameraX 1.4.2](https://developer.android.com/jetpack/androidx/releases/camera#1.4.2) and [ZXing Core 3.5.3](https://github.com/zxing/zxing/tree/zxing-3.5.3), under [Apache-2.0](../../LICENSES/Apache-2.0.txt). QR frames are decoded on-device without Google Play Services or saving photos.

## Verification scope

JVM tests cover invite and connection-code encoding, browser Web Crypto signature vectors, protocol version and size bounds, stop messages, and local HTTPS certificate and Origin behavior. The integrated 0.5.0 candidate was tested on an API 35 emulator with a browser receiver, the LAN bridge, and a local HTTPS hosted-mailbox fixture. Those checks covered an in-place 0.4.0 upgrade, screen-off playback, unified LAN and hosted reconnect, and playback after a signed legacy claim.

Owner-reported handset upgrade, background playback, reconnect and public-IP Internet playback apply to earlier builds. Before publishing 0.5.0, verify the exact signed APK on the intended hosted mailbox and matching browser host: redeem a fresh older-format invite and a unified invite, play audio, and reconnect from saved access. Physical-device coverage on Android 8/9 and a current device remains separate from the emulator checks.
