# Local bridge

`dsdweb-bridge` connects the web decoder to a local receiver or to a receiver on your LAN.
Download the CI artifact or run `go build -trimpath -o dsdweb-bridge .` from `bridge/`.
There is no installer and no administrator access is needed. On Windows the artifact is `dsdweb-bridge.exe`.

## Start a source

| Source | Command | Receiver setup |
| --- | --- | --- |
| rtl_tcp I/Q | `dsdweb-bridge -mode rtl-tcp -endpoint 127.0.0.1:1234` | Start your `rtl_tcp` server first. Set the starting frequency in DSDWeb; tuner controls and trunking go through the rtl_tcp connection. Gain and PPM come from the RTL-SDR settings saved in this browser. |
| SDR++ PCM over TCP | `dsdweb-bridge -mode pcm-tcp -endpoint 127.0.0.1:7355` | In SDR++ select **Network**, **TCP**, `127.0.0.1:7355`, **48000 Hz**, and turn **Stereo** off. Start the sink; the bridge connects as a TCP client. |
| SDR++ PCM over UDP | `dsdweb-bridge -mode pcm-udp -endpoint 7355` | Use the same audio settings with **UDP**. The sink sends to `127.0.0.1:7355`; the bridge receives on that address. |

For PCM, tune SDR++ to the desired channel first and send demodulated discriminator audio
without de-emphasis or audio effects. For trunking, enable SDR++'s Rigctl Server for the same
VFO and add `-rigctl 127.0.0.1:4532` to the PCM bridge command. The decoder's native rigctl
client can then tune the receiver and follow grants. Start on the control channel, select the
appropriate decode mode, load a channel map if the system requires one, and enable **Trunking**.

If pairing succeeds but the browser reports **Sample source unavailable**, check that the
upstream is listening before clicking **Connect**. On Windows, the PothosSDR `rtl_tcp` took
about six seconds to initialize the dongle before opening its IPv4 listener. When using
`rtl_tcp -a 127.0.0.1 -p 1234`, set the bridge endpoint to `127.0.0.1:1234` and wait for
`netstat -ano` to show that address as `LISTENING`, then reconnect in the browser.

## Pair in the browser

1. In **Source**, select **Network bridge**. Enter the URL and pairing token printed by the
   bridge, select a decode mode, and click **Connect**. The default URL is `ws://127.0.0.1:8765/bridge`.
2. Chrome may ask to access devices on your local network. Allow access for the DSDWeb site you
   trust: the browser needs it to reach the bridge on this computer. If you blocked it, allow
   **Local network access** in the site's settings and reconnect. The app still needs COOP and
   COEP for its shared-memory decoder.
3. For a hosted deployment, start the bridge with `-origin https://your-app.example` (exact
   origin, no trailing slash). Local development allows `localhost`, `127.0.0.1` and `[::1]`
   on HTTP ports 4173, 5173 and 8791–8794.

The WebSocket and UDP listeners bind to `127.0.0.1`. The browser cannot choose an upstream
address: set that on the bridge command line. One stream can run at a time. The token is
printed once per launch, sent in the first WebSocket frame, and kept out of app storage and
the URL. Restart the bridge to rotate it. Control frames are bounded and checked against
the rtl_tcp and receive-only rigctl commands that the decoder uses.

## Tests

Run `go test ./...` from `bridge/`. To include the bridge browser tests in `pnpm test:e2e`,
set `DSDWEB_BRIDGE_BIN` to the path of a built executable. Those tests use fake TCP receivers;
the Go suite also covers UDP. CI builds the Windows x64, Linux x64 and macOS arm64 binaries.
