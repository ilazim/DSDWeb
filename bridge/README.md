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

## One-step LAN invites

The [headless receiver package](../docs/guide/HEADLESS_RECEIVER.md#set-up-lan-and-play-a-first-call) starts its own HTTPS bridge and issues invites from a local command. The steps below are for a browser receiver.

The bridge can exchange WebRTC connection details for an offline LAN. This is a separate
mode from relaying samples. Run it on a machine on the same LAN as the receiver and client:

```sh
dsdweb-bridge -lan-listen 192.168.1.10:8766 -lan-cert cert.pem -lan-key key.pem \
  -origin https://your-app.example
```

The HTTPS address entered in DSDWeb must match the certificate and be trusted by both
browsers. Configure the local firewall to allow that port on the LAN only. For a network
with no internet access, point `-lan-app` at the built `apps/web/dist` and set `-origin` to
the bridge's own HTTPS origin, e.g. `https://receiver.example:8766`; both browsers then
open that local address. A private DNS name and a certificate issued by a CA already
trusted by both devices work without internet access.
To let a host on a configured web app and a guest on the bridge-served app use the same
mailbox, set `-origin` to the web app's origin and `-lan-app-origin` to the bridge's
exact HTTPS origin.

If the published app should also be able to join over LAN, keep the existing
`-origin` and `-lan-app-origin` settings and add `-lan-guest-origin https://published-app.example`.
Use the exact HTTPS origin as sent by a browser (no trailing slash, and omit the default
port `443`). The extra origin must differ from both existing origins. It can submit
offers at `/lan-pair/offer` and perform that endpoint's POST preflight; it cannot poll
for offers, send host answers, or gain cross-origin access to the bridge's static files.
The guest browser must still reach the LAN bridge and trust its TLS certificate.

To issue unified internet invites from the bridge-served app, build it with the
[public app URL](../apps/web/DEPLOY.md) for the same signaling project. The invite key
also works when pasted into the bridge app on the LAN.

On the receiver, turn on sharing, select **LAN without internet**, and enter the HTTPS
address and the bridge's host token. Create an invite when the bridge is ready. The client
scans the invite QR or pastes the invite key; the connection starts automatically. Keep
the receiver tab and bridge running. The bridge carries the signed connection requests
and answers; radio data still passes directly between the browsers.
