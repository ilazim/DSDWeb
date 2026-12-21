# Quick start

The app is a static web app served by the deployment described in [Deployment and hosting](../../apps/web/DEPLOY.md). The decoder needs cross-origin isolation (COOP and COEP headers); without them nothing decodes. Chrome and Edge are the supported browsers for live input.

## Start a decode

1. Open the app. The Monitor is the default tab.
2. In the Source panel, pick an input source: **WAV file**, **I/Q replay**, **Microphone**, **RTL-SDR**, or **Network bridge**.
3. Pick a decode mode in the Decode section: Auto, P25 Phase 1, P25 Phase 2, DMR, NXDN48, NXDN96, D-STAR, YSF, dPMR, M17, EDACS, ProVoice. TETRA requires an I/Q source.
4. Start the decode: **Start decode** for files, **Connect** for live inputs (microphone, RTL-SDR, network bridge). **Stop** or **Space** stops.

## Sources

- **WAV file** - choose a `.wav` file. WAV input is decoded as fast as possible; a long WAV can overrun the playback ring (see [Worker API and audio playback](../../packages/engine/AUDIO.md)).
- **I/Q replay** - choose an I/Q data file and a sidecar JSON file. The sidecar must be a JSON object. Use paced I/Q replay for realtime playback (see [Worker API and audio playback](../../packages/engine/AUDIO.md)).
- **Microphone** - choose a device. The page must be secure and cross-origin-isolated; polarity invert and input level are available.
- **RTL-SDR** - choose a device (Chrome/Edge with WebUSB required). Set frequency, gain (Auto or dB), PPM (with the AUTO toggle), sample rate and bias tee before start.
- **Network bridge** - set the bridge URL (default `ws://127.0.0.1:8765/bridge`) and the pairing token from the bridge console. See [Local bridge](../../bridge/README.md).

## Accounts

The app works without an account; data stays in the browser. Account sign-in is optional and not enabled on the live site; setup is described in [supabase/README.md](../../supabase/README.md).

## Remote access

To share a receiver, open **Share** and create an invite. The other device opens the link, scans the
QR code, or pastes the invite key in **Remote**. On phones and tablets the app opens in the **Remote
client** with **Live** as the default tab; only tabs allowed by the role and bandwidth mode are
shown. Use the [HTTPS bridge](../../bridge/README.md#one-step-lan-invites) for a LAN without
internet. See [receiver sharing](../../README.md#share-a-receiver-with-one-invite).
