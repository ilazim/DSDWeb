# User guide

This guide covers the public DSDWeb app. It links to the detailed setup pages instead of repeating them.

## Contents

- [Quick start](QUICK_START.md) - start a decode from a source: WAV file, I/Q replay, microphone, RTL-SDR over WebUSB, or the local network bridge.
- [Operating the Monitor](OPERATING_MONITOR.md) - the Monitor panels: source, system readout, spectrum and scope plots, quality, link status, event log, recording, shortcuts and themes.
- [Trunking and lists](TRUNKING_AND_LISTS.md) - trunking, channel maps, group lists and follow policies.
- [Heard](HEARD.md) - systems, talkgroups and radio IDs heard, workbook export, and adding talkgroups to a list.
- [Troubleshooting and browser support](TROUBLESHOOTING.md)

## Status

This guide describes the app as deployed on `main`.

- The app works without an account; data stays in the browser.
- Account sign-in is optional. It is not enabled on the live site. Setup is described in [supabase/README.md](../../supabase/README.md).
- Use **Share** to invite clients and **Remote** to connect. See [receiver sharing](../remote-access.md).

Detailed setup pages:

- [Deployment and hosting](../../apps/web/DEPLOY.md)
- [Local bridge](../../bridge/README.md)
- [Worker API and audio playback](../../packages/engine/AUDIO.md)
- [Device-only radio keys](../../packages/keys/README.md)
