# DSDWeb Remote for Android

DSDWeb Remote for Android listens to a running DSDWeb browser receiver. The [0.5.0 debug prerelease](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.5.0-preview) requires Android 8 or later. Decoding and radio input stay on the desktop host. To listen without installing an APK, use the [mobile web Remote client](RECEIVER_SHARING.md#join-and-listen).

## Install the published preview

1. Open the [0.5.0 release](https://github.com/ilazim/DSDWeb/releases/tag/android-v0.5.0-preview) and download `DSDWeb-Remote-0.5.0-debug.apk` from **Assets**. The release also provides a SHA-256 checksum.
2. Open the downloaded APK. If Android asks, allow that download source to install the app, then follow its prompts. Updating a previous debug build signed by the same signer can retain saved access.
3. Ask the receiver owner for an invite with a role that lets you hear audio. The browser host must keep sharing and decoding. No DSDWeb account is needed on the phone.

## Join over Internet or offline LAN

1. In the native app, use **Paste** with the link or key, or choose **Scan QR**. Both start connecting automatically. Camera permission is only needed for scanning. A standard HTTPS invite link still opens the web app if tapped in a browser; use paste, scan, or the Android share sheet to join in the native app.
2. For offline LAN, connect to the local network and make sure Android trusts the pairing bridge's HTTPS certificate. A unified invite chooses from the routes it offers. If you're typing an older-format key that doesn't start automatically, select **Start listening** once the key is complete.
3. Playback starts when the role permits audio, the host has audio to send, and Android grants audio focus. Production internet connections need a direct WebRTC path.

**Updating from 0.3.0:** use 0.5.0 to redeem a new older-format internet invite on the updated service. A still-valid saved grant can reconnect. If the old invite was cleared or revoked, ask for a new one.

## Listen, reconnect and disconnect

- **Live** shows the current receiver and calls allowed by the role. **Listen** has volume, mute, bandwidth and receive selection. Choose **Full** for plots if the host and role support them. **Signal**, **History**, and **Controls** depend on permissions and available data; receiver controls also respect the host's lock.
- Playback can continue after you leave the app's activity. Use **Disconnect** to stop, or return to the named receiver under **Saved access** to reconnect. Host revocation or expired guest access prevents reconnect.
- A phone explicitly admitted as **Owner** can ask a running unified-capable receiver to issue a guest invite. Listener and Operator access do not grant that permission.
- Native TURN relay playback and live RTL-SDR controls are outside this release's verification. See the release notes for the verified scope.

[Tagged Android guide](https://github.com/ilazim/DSDWeb/blob/android-v0.5.0-preview/apps/android/README.md) · [Receiver sharing and host roles](RECEIVER_SHARING.md) · [Troubleshooting](TROUBLESHOOTING.md)
