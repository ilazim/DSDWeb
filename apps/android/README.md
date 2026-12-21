# DSDWeb Remote for Android

This native Kotlin and Jetpack Compose client listens to an existing DSDWeb browser receiver on the same LAN. It runs on Android 8+ (API 26). The browser receiver and bridge handle decoding, admission and filtering. The Android client uses native WebRTC to receive and play Opus; it requires no DSDWeb account or Internet signaling.

## Build

Use JDK 17, Android SDK Platform 35 and Build Tools 35.0.0. Set `ANDROID_HOME` or put `sdk.dir` in `local.properties`, then run from `apps/android/`:

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

On Windows run `gradlew.bat` with the same arguments. The APK is `app/build/outputs/apk/debug/app-debug.apk`. Gradle 8.11.1 is pinned with a distribution checksum; Android Gradle Plugin is 8.9.2 and Kotlin is 2.1.21.

## Use a LAN invite

1. Follow the [bridge LAN instructions](../../bridge/README.md#one-step-lan-invites), enable sharing in the receiver browser and create an invite that allows audio.
2. Paste the invite key or its join link. With the app served by the bridge, leave **Browser origin** blank. If the browser app is served elsewhere, enter the exact HTTPS origin configured by the bridge operator. Android must trust the HTTPS certificate for the endpoint in the signed invite.
3. Tap **Start listening**. Once admitted, the foreground playback service can continue after leaving the activity. Tap **Disconnect** to stop. Use **Reconnect to saved receiver** to explicitly start a new session with the saved device access.

The bridge origin check, HTTPS validation and the in-band signed receiver identity check all apply. The app keeps the device key in Android Keystore; it saves the endpoint and public host pin in authenticated app-private storage only after signed admission. It does not store the invite. The receiver still controls live access, expiry, role and audio filtering.

## Native dependency

`io.github.webrtc-sdk:android:150.7871.10` is pinned from Maven Central (AAR SHA-256 `a7fce0bd117e52e7dcf5f89a8a706ff4b7c03fb54f496fb404a03f87b215e343`). The [Android SDK release](https://github.com/webrtc-sdk/android/releases/tag/v150.7871.10) identifies the corresponding [pinned libwebrtc source](https://github.com/webrtc-sdk/webrtc/tree/45da21b2e48019b9b7c4ef158e73aad7cfb7793e) and [build release](https://github.com/webrtc-sdk/webrtc-build/releases/tag/m150.7871.10) for reviewing and updating it. The AAR declares API 21 minimum and contains `arm64-v8a`, `armeabi-v7a`, `x86_64`, and `x86`. Both 64-bit native libraries have 16 KiB ELF load alignment. The artifact declares [BSD-3-Clause](LICENSES/WebRTC-BSD-3-Clause.txt) for WebRTC; the SDK packaging repository is [MIT](LICENSES/WebRTC-SDK-MIT.txt).

## Verification scope

JVM tests cover invite and connection-code encoding, browser Web Crypto signature vectors, protocol version and size bounds, stop messages, and local HTTPS certificate and Origin behavior. For a native smoke test, use a local browser receiver and the unchanged bridge with a clear replay fixture. Verify that playback receives Opus, disconnect and reopen with saved access, then revoke the invite on the receiver and verify that the connection stops and the old invite is refused.

The phone acceptance test still needs Android 8/9 and a current Android device, including at least 30 minutes of recurring audible replay with the screen locked, Wi-Fi loss and recovery, focus changes, and headset removal. An emulator can establish its own screen-off and playout state but cannot verify those physical-device results.
