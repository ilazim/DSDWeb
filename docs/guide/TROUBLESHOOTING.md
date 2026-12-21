# Troubleshooting and browser support

## Browser support

- Use desktop Chrome or Edge for local decoding and live input (WebUSB for RTL-SDR, getUserMedia for microphone). Windows 10/11 is the primary target.
- The app needs cross-origin isolation (COOP and COEP) for the decoder; without it nothing decodes. See [Deployment and hosting](../../apps/web/DEPLOY.md).
- To join a shared receiver, the browser **Remote** client needs WebRTC (`RTCPeerConnection`, data channels and audio), WebCrypto and IndexedDB, plus Web Audio for audio playback; it needs no WebUSB or SharedArrayBuffer. On phones and tablets the app opens directly in the Remote client, showing only tabs allowed by the role and bandwidth mode. A local Firefox Listener fixture test is verified; Safari/WebKit end-to-end support, wider physical-device coverage and routed-network parity are not established.

## Live input problems

- RTL-SDR does not appear: needs Chrome or Edge with WebUSB; check site permissions.
- Microphone: needs a secure, cross-origin-isolated page with media capture; check device selection and polarity/level.
- Network bridge: check the URL and pairing token (see [Local bridge](../../bridge/README.md)); Chrome may ask for local network access.

## Decode problems

- Nothing decodes: check that the page is cross-origin isolated (COOP and COEP headers).
- WAV: choose a `.wav` file. I/Q replay needs the data file and a sidecar JSON object.
- TETRA requires an I/Q source.
- Trunking: trunking needs a live source; lists must be applied; policies apply on the next start (see [Trunking and lists](TRUNKING_AND_LISTS.md)).

## Account

Accounts are not configured in this build; data stays in this browser.
