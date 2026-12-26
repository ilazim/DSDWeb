# DSDWeb Remote for Android

DSDWeb Remote for Android listens to a running DSDWeb browser receiver. The public release is the [0.3.0 debug prerelease](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.3.0-preview) for Android 8 or later. Decoding and radio input stay on the desktop host. To listen without installing an APK, use the [mobile web Remote client](RECEIVER_SHARING.md#join-and-listen).

## Install the published preview

1. Open the [0.3.0 release](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.3.0-preview) and download `DSDWeb-Remote-0.3.0-debug.apk` from **Assets**. The release also provides a SHA-256 checksum.
2. Open the downloaded APK. If Android asks, allow that download source to install the app, then follow its prompts. Updating a previous debug build signed by the same signer can retain saved access.
3. Ask the receiver owner for an account-free invite for **Invite link or key** or **LAN without internet**, with a role that lets you hear audio. The browser host must keep sharing and decoding. No DSDWeb account is needed on the phone.

## Join over Internet or offline LAN

1. In the native app, paste the invite link or key, or use **Scan invite QR**. Camera permission is required only for scanning. For a hosted invite, check that the form identifies it as an **Internet invite**.
2. For offline LAN, connect the phone to the reachable local network and make sure Android trusts the pairing bridge's HTTPS certificate. If the bridge serves the web app, leave **Browser origin** blank. If the host uses a separately served web app, enter the exact HTTPS origin given by the bridge operator.
3. Tap **Start listening**. Playback starts if the role permits audio, the host has audio to send and Android grants audio focus. For an Internet invite, the connection also needs a direct WebRTC path on production; a ready host mailbox alone doesn't mean audio can reach your phone.

The [0.3.0 pairing guide](https://github.com/ilazim/DSDWeb/blob/android-v0.3.0-preview/apps/android/README.md) covers these two separate invite types. Use the invite for the network you intend to use.

![Android Remote 0.3.0 before pairing, with the invite field and Start listening button](../screenshots/gallery/android-remote-connect.png)

## Listen, reconnect and disconnect

- **Live** shows the current receiver and calls allowed by the role. **Listen** has volume, mute, bandwidth and receive selection. Choose **Full** for plots if the host and role support them. **Signal**, **History**, and **Controls** depend on permissions and available data; receiver controls also respect the host's lock.
- Playback can continue after you leave the app's activity. Use **Disconnect** to stop, or return to the named receiver under **Saved authorisations** to reconnect. If a first Internet claim was interrupted, look for **Resume pending Internet invite**. Host revocation or expired guest access prevents reconnect.
- Alerts, recording and waterfall history are absent in 0.3.0. The released APK has API 35 emulator evidence for upgrade, autoplay, reconnect and revocation, and Internet signaling was exercised against a local HTTPS mailbox. The release notes do not establish public Internet or TURN media, prolonged handset playback, or audio-focus recovery on physical devices.

[Tagged Android guide](https://github.com/ilazim/DSDWeb/blob/android-v0.3.0-preview/apps/android/README.md) · [Receiver sharing and host roles](RECEIVER_SHARING.md) · [Troubleshooting](TROUBLESHOOTING.md)
