# Troubleshoot DSDWeb

Start with the exact status or error message. If you are unsure whether the problem is the decoder or your radio, run the [known P25 voice replay](QUICK_START.md#replay-your-first-call) in desktop Chrome or Edge.

## Replay won't start

- **Cross-origin isolation is required:** the WebAssembly decoder needs shared memory. Use [production DSDWeb](https://dsdweb.inteser.xyz/) or check the [self-hosting headers and WASM setup](https://github.com/ilazim/DSDWeb/blob/main/apps/web/DEPLOY.md).
- **I/Q replay:** choose both the samples and the matching JSON sidecar. Make sure the sidecar is a JSON object and the downloaded file isn't an HTML page. Select the mode that matches the capture.
- **WAV:** use a recording of the original discriminator audio. An exported recording of decoded speech does not contain the symbols needed to decode a call. **TETRA** needs I/Q.

## Live input is missing or unstable

| Symptom | First checks |
| --- | --- |
| RTL-SDR does not appear or connect | Use desktop Chrome/Edge and confirm WebUSB, site permission and a compatible dongle and driver. Close other tuner software. Check the cable or port. |
| RTL-SDR has dropped bytes | Check **Link** for drops and reopens. Stop the decoder, try a supported lower sample rate, then reconnect. If fixed-span following is in use, recheck that the channels still fit. |
| Microphone or line-in meter is flat or clips | Check OS routing and browser permission, choose the correct physical or virtual input, and adjust input level. Feed the original digital waveform and disable audio effects. Try polarity inversion if needed. |
| Sample source unavailable | Start the `rtl_tcp` or SDR++ upstream before connecting. Confirm the bridge endpoint, printed URL and current pairing token. For a hosted app, verify the exact `-origin` and allow local-network access if prompted. |

See [input setup](RTL_SDR.md) and the [bridge reference](https://github.com/ilazim/DSDWeb/blob/main/bridge/README.md) for source-specific steps.

### A spike stays in the middle of the spectrum

Retune the receiver slightly. If the spike follows the center, it is likely a DC offset from the receiver. Select **Hide DC spike** above the plots in **Monitor** to suppress it in the spectrum and waterfall. This display setting does not change decoding or recordings. Leave it off when checking for a real signal at the center.

## No sound or choppy audio

- Check **Audio** volume and mute, the browser or system's output device and the playback indicators. Start with **Start decode** or **Connect** so the browser can enable audio from a user action.
- A control channel can produce system data without a voice call. Replay the voice sample to check the playback path. A long WAV can decode faster than audio can play; try a short WAV or paced I/Q replay.
- For **Remote**, select **Enable audio** if shown, use a bandwidth mode that carries audio, and verify that your role and receive selection allow the talkgroup. The host needs to be awake, connected and receiving a clear call. On Android, check app and media volume and whether another app has audio focus.

## Control decodes but voice doesn't follow

Confirm the input can tune, the control frequency and mode match the site, and trunk following is enabled. Check the selected channel map and group list and use **Apply lists**. If **Follow listed** is on, verify the talkgroup has permission to follow. Restart for start-time policy changes in single-decoder mode. For **Simultaneous trunking**, check **Span plan** and **Latest outside span**; out-of-span grants do not retune the SDR. See the [DMR](DMR.md#follow-a-compatible-tier-iii-site) and [P25](P25.md#monitor-a-live-channel-or-trunked-site) examples.

## An invite doesn't connect

- **Any invite:** confirm the receiver is running and sharing. For a first join, check invite validity and remaining uses. For saved access, use the same browser profile and site or the same Android install; ask whether the host revoked access or guest access expired.
- **Internet:** the host and recipient need signaling and a direct media path on production. Restrictive NAT or CGNAT can block audio and data even when the hosted receiver is visible. [Direct Internet requirements](RECEIVER_SHARING.md#direct-internet-sharing).
- **Offline LAN:** confirm the HTTPS bridge is running, both devices trust its certificate, and guest Wi-Fi isn't isolating them. A browser host reports **LAN bridge ready**. Use the local bridge-served app if the network has no uplink. [Offline setup](RECEIVER_SHARING.md#offline-lan-sharing).
- **Headless receiver:** confirm local readiness with `counts`, and use `routes` for a dual-route invite. The operator starts the source manually after pairing. See [saved access and restart recovery](HEADLESS_RECEIVER.md#keep-saved-access-through-restarts) and [direct UDP requirements](HEADLESS_RECEIVER.md#add-hosted-internet-signaling).
- **Connected but missing plots, history or controls:** confirm the role permits the feature. Use **Full** for available plots. For disabled controls check the control lock, the current receiver and the host's opt-in for session changes.

If the problem persists, [open an issue](https://github.com/ilazim/DSDWeb/issues) with the browser and OS or Android APK version, site or deployment, input, decode mode, and exact error. For pairing, say whether it was Internet or LAN and whether joining, playback or saved reconnect failed. Give a public fixture name if it reproduces the problem. Omit private invites, tokens, account details and radio traffic.
