# Set up an RTL-SDR in Chrome or Edge

Use a compatible RTL-SDR directly in desktop Chrome or Edge, bring in discriminator audio or I/Q from another receiver, or replay a file. **Input** tells DSDWeb where the samples come from; **Decode → Mode** tells it which digital radio signal to look for.

## Before connecting

The browser decoder needs a secure, cross-origin-isolated page. [The production app](https://dsdweb.inteser.xyz/) provides this; [self-hosted deployments](https://github.com/ilazim/DSDWeb/blob/main/apps/web/DEPLOY.md) must set the required headers. Desktop Chrome and Edge are the supported browsers for live input, with Windows 10/11 as the primary target. For native reception using a named dongle, see the separate [headless receiver guide](HEADLESS_RECEIVER.md#set-up-lan-and-play-a-first-call).

## Connect an RTL-SDR over WebUSB

1. Attach an appropriate antenna and plug in your dongle. Close other software using it, including a running `rtl_tcp` server for that dongle. Direct USB uses the browser's WebUSB device chooser; a compatible device, OS driver and site permission all matter. The current chooser filters for USB ID `0bda:2838`; that ID alone doesn't guarantee every tuner variant will work.
2. In **Monitor → Source**, choose **RTL-SDR**. Choose a previously authorized device or leave **Request a device…** selected to authorize one when you select **Connect**.
3. Enter **Frequency (MHz)** for the authorized voice or control channel. Start with **Auto** gain if you don't have a tested setting. Leave **Bias tee** off unless a connected antenna accessory needs and supports power through the coax. Set **Sample rate (MS/s)** before starting; wider sampling captures more spectrum and increases data and processing load.
4. Select the matching **Decode → Mode**, then **Connect**. If the chooser opens, select the intended dongle and grant access. Check the **Link** panel for requested and tuned frequencies, dropped bytes and reopens. The decoder can apply a tuner offset, so check the requested frequency and spectrum as well as the reported tuner center.
5. Use **Quality** and **Event log** to check whether the signal is actually decoding. If the carrier is offset, check **PPM** correction; ordinary reception offers automatic correction, while **Simultaneous trunking** uses manual PPM. Select **Stop** when finished so other software can use the device.

If the device is missing or busy, check the browser, permission, cable, port, and whether the OS driver gives the browser access to that USB device. If the signal drops and dropped bytes increase, try a supported lower sample rate. Automatic recovery after a retryable USB fault requires the same authorized dongle with an unambiguous serial number. A simulated WebUSB fault test verifies retry behavior; physical unplug/replug and extended hardware reliability are separate checks.

## Microphone, line-in or virtual audio

1. Tune the upstream radio or SDR app to the intended channel. Route its discriminator output — the demodulated digital waveform — into a physical input or virtual audio cable. Turn off de-emphasis and audio effects in that path. Speaker audio that has already been decoded into speech won't work as decoder input.
2. Choose **Microphone** in Source, select the matching device or the system default, pick a decode mode and select **Connect**. Allow microphone access when prompted. The browser uses the same permission for line-in and virtual inputs.
3. Check that the input meter moves and avoid clipping; lower the upstream level if needed. Try polarity inversion if your equipment outputs inverted discriminator audio. Frequency is controlled upstream, so this input cannot retune a live system for trunk following.

## Network bridge input

Run [`dsdweb-bridge`](https://github.com/ilazim/DSDWeb/blob/main/bridge/README.md#start-a-source) on the browser computer. Its sample-input listener is local; the bridge can connect to a supported upstream receiver. Start that receiver first.

| Upstream | Example launch | Receiver setup |
| --- | --- | --- |
| `rtl_tcp` | `dsdweb-bridge -mode rtl-tcp -endpoint 127.0.0.1:1234` | Start `rtl_tcp` on the given endpoint and set the initial frequency in DSDWeb. The bridge forwards I/Q and supports tuner control. |
| SDR++ discriminator audio, TCP | `dsdweb-bridge -mode pcm-tcp -endpoint 127.0.0.1:7355` | In SDR++, use **Network → TCP**, 48,000 Hz, **Stereo** off, and start the sink. |
| SDR++ discriminator audio, UDP | `dsdweb-bridge -mode pcm-udp -endpoint 7355` | Use **Network → UDP** with the same mono sample rate and destination `127.0.0.1:7355`. |

Add `-origin https://dsdweb.inteser.xyz` for the production site, or use the exact origin of your own hosted app without a trailing slash. In **Monitor → Source → Network bridge**, enter the printed URL (default `ws://127.0.0.1:8765/bridge`) and pairing token, select a mode, and select **Connect**. Allow local-network access for the site if Chrome prompts. If the app reports **Sample source unavailable**, confirm the upstream is already running and listening, then reconnect.

For a PCM source, tune the SDR before connecting and send discriminator audio without effects. If your setup needs trunking, run SDR++'s Rigctl Server for the same VFO and add `-rigctl 127.0.0.1:4532` to the matching PCM bridge command. Without tuner control, the decoder receives the channel selected upstream. The sample bridge handles one stream at a time; [offline receiver sharing](RECEIVER_SHARING.md#offline-lan-sharing) uses the bridge's separate HTTPS pairing mode.

## Replay a recording

- **WAV file** takes a recording of the digital signal, such as discriminator audio. Use **Start decode**. WAV decode runs as fast as possible, so a long WAV can overrun playback.
- **I/Q replay** takes both the samples and their matching dsd-neo JSON sidecar. The web app paces I/Q replay in real time. Try the [known P25 pair](QUICK_START.md#replay-your-first-call) before diagnosing your own capture.

File replay tests the decoder. It cannot test your antenna, USB link or ability to retune a live receiver. TETRA needs an [I/Q-capable input](PROTOCOLS.md).

[Monitor controls and readouts](OPERATING_MONITOR.md) · [Bridge setup](https://github.com/ilazim/DSDWeb/blob/main/bridge/README.md) · [Troubleshooting](TROUBLESHOOTING.md)
