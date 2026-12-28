# User guide

This guide covers the public DSDWeb app and the separately operated private headless receiver. It links to detailed setup pages instead of repeating them.

Read the [published documentation](https://dsdweb.inteser.xyz/docs/) for the same guides in the browser.

## Contents

- [Quick start](QUICK_START.md) - start a decode from a source: WAV file, I/Q replay, microphone, RTL-SDR over WebUSB, or the local network bridge.
- [RTL-SDR setup](RTL_SDR.md), [DMR Tier II and Tier III](DMR.md), [P25 Phase 1 and Phase 2](P25.md), and [supported protocols](PROTOCOLS.md)
- [Operating the Monitor](OPERATING_MONITOR.md) - the Monitor panels: source, system readout, spectrum and scope plots, quality, link status, event log, recording, shortcuts and themes.
- [Trunking and lists](TRUNKING_AND_LISTS.md) - trunking, channel maps, group lists and follow policies.
- [Heard](HEARD.md) - systems, talkgroups and radio IDs heard, workbook export, and adding talkgroups to a list.
- [Receiver sharing](RECEIVER_SHARING.md), [headless receiver setup](HEADLESS_RECEIVER.md), and [Android Remote](ANDROID.md)
- [Troubleshooting and browser support](TROUBLESHOOTING.md)

## Status

The web app guides describe the app as deployed from `main`.

- The app works without an account; data stays in the browser.
- Account sign-in is optional. It is not enabled on the live site. Setup is described in [supabase/README.md](../../supabase/README.md).
- Use **Share** to invite clients and **Remote** to connect. See [receiver sharing](../remote-access.md).
- The [headless receiver](HEADLESS_RECEIVER.md) has separate private Windows and Linux x64 builds. It is not part of the production deployment.

Detailed setup pages:

- [Deployment and hosting](../../apps/web/DEPLOY.md)
- [Local bridge](../../bridge/README.md)
- [Worker API and audio playback](../../packages/engine/AUDIO.md)
- [Device-only radio keys](../../packages/keys/README.md)
