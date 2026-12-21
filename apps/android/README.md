# DSDWeb Remote for Android

This native Kotlin and Jetpack Compose client listens to an existing DSDWeb browser receiver over the Internet or an offline LAN. It runs on Android 8+ (API 26). The host handles decoding, admission and filtering. The Android client uses native WebRTC to play Opus and does not need a DSDWeb account.

## Build

Use JDK 17, Android SDK Platform 35 and Build Tools 35.0.0. Set `ANDROID_HOME` or put `sdk.dir` in `local.properties`, then run from `apps/android/`:

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

On Windows run `gradlew.bat` with the same arguments. The APK is `app/build/outputs/apk/debug/app-debug.apk`. Gradle 8.11.1 is pinned with a distribution checksum; Android Gradle Plugin is 8.9.2 and Kotlin is 2.1.21.

## Use an Internet invite

1. In the browser receiver, enable Internet sharing and make an invite that allows account-free access and audio.
2. Paste its link or `token.hostKey`, or use **Scan invite QR**. Check that the form shows **Internet invite** and tap **Start listening**. The camera permission is requested only when scanning; paste is always available.
3. Use **Reconnect to saved Internet receiver** to resume access, including after an interrupted claim. The app keeps a per-invite device identity and reuses the same mailbox credential. The host can revoke or expire access.

The default build uses the same public Supabase URL and publishable key as [`apps/web/.env.production`](../web/.env.production). The link's origin is never used to choose a hosted API. A local fixture build can override `dsdwebInternetUrl` and `dsdwebInternetPublishableKey` using Gradle `-P` properties. Use only publishable credentials. Internet peers use direct WebRTC with STUN first; when the configured mailbox issues temporary TURN credentials, ICE can also use the advertised UDP and TLS relays. Production may have no relay for a receiver. A web host that can answer the mailbox may still be unreachable over WebRTC.

## Use a LAN invite

1. Follow the [bridge LAN instructions](../../bridge/README.md#one-step-lan-invites), enable sharing in the receiver browser and create an invite that allows audio.
2. Paste or scan the invite key or join link. With the app served by the bridge, leave **Browser origin** blank. If the browser app is served elsewhere, enter the exact HTTPS origin configured by the bridge operator. Android must trust the HTTPS certificate for the endpoint in the signed invite.
3. Tap **Start listening**. Once admitted, the foreground playback service can continue after leaving the activity. Tap **Disconnect** to stop. Use **Reconnect to saved LAN receiver** to start a new session with the saved device access.

The bridge origin check, HTTPS validation and the in-band signed receiver identity check all apply. The app keeps its device keys in Android Keystore and stores receiver data in authenticated app-private storage. The LAN invite is not saved, and the Internet invite token is removed from its encrypted record after a successful claim. The receiver controls live access, expiry, role and audio filtering.

## Native dependency

`io.github.webrtc-sdk:android:150.7871.10` is pinned from Maven Central (AAR SHA-256 `a7fce0bd117e52e7dcf5f89a8a706ff4b7c03fb54f496fb404a03f87b215e343`). The [Android SDK release](https://github.com/webrtc-sdk/android/releases/tag/v150.7871.10) identifies the corresponding [pinned libwebrtc source](https://github.com/webrtc-sdk/webrtc/tree/45da21b2e48019b9b7c4ef158e73aad7cfb7793e) and [build release](https://github.com/webrtc-sdk/webrtc-build/releases/tag/m150.7871.10) for reviewing and updating it. The AAR declares API 21 minimum and contains `arm64-v8a`, `armeabi-v7a`, `x86_64`, and `x86`. Both 64-bit native libraries have 16 KiB ELF load alignment. The artifact declares [BSD-3-Clause](LICENSES/WebRTC-BSD-3-Clause.txt) for WebRTC; the SDK packaging repository is [MIT](LICENSES/WebRTC-SDK-MIT.txt).

Scanning uses [AndroidX CameraX 1.4.2](https://developer.android.com/jetpack/androidx/releases/camera#1.4.2) and [ZXing Core 3.5.3](https://github.com/zxing/zxing/tree/zxing-3.5.3), under [Apache-2.0](../../LICENSES/Apache-2.0.txt). QR frames are decoded on-device without Google Play Services or saving photos.

## Verification scope

JVM tests cover invite and connection-code encoding, browser Web Crypto signature vectors, protocol version and size bounds, stop messages, and local HTTPS certificate and Origin behavior. For a native smoke test, use a local browser receiver and the unchanged bridge with a clear replay fixture. Verify that playback receives Opus, disconnect and reopen with saved access, then revoke the invite on the receiver and verify that the connection stops and the old invite is refused.

The phone acceptance test still needs Android 8/9 and a current Android device, including at least 30 minutes of recurring audible replay with the screen locked, Wi-Fi loss and recovery, focus changes, and headset removal. An emulator can establish its own screen-off and playout state but cannot verify those physical-device results.
