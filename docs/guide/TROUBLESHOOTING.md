# Troubleshooting and browser support

## Browser support

- Chrome and Edge are supported, including live input (WebUSB for RTL-SDR, getUserMedia for microphone).
- The app needs cross-origin isolation (COOP and COEP) for the decoder; without it nothing decodes. See [Deployment and hosting](../../apps/web/DEPLOY.md).
- Firefox and Safari are not supported by the app.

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
