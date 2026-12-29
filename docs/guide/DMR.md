# DMR Tier II and Tier III

Select **DMR** in DSDWeb for both tiers. For a conventional Tier II channel, tune directly to the frequency carrying the call. To follow a compatible Tier III site, start on the control channel and let decoded grants direct the receiver to voice traffic.

## What the two tiers mean

| | Tier II — conventional | Tier III — trunked |
| --- | --- | --- |
| Where to start | The conventional simplex frequency or the repeater's output (the frequency it transmits on). | The site's active control-channel frequency. |
| How calls get a channel | Users are assigned a channel or slot in advance. | The system assigns an available voice channel and slot to a call. |
| What DSDWeb needs | A received signal or recording in **DMR** mode. Leave **Trunking** off. | A tunable live input, the site's channel-to-frequency map where needed, and trunk following configured in **DMR** mode. |

Both tiers use two time slots on a 12.5 kHz radio channel. In Monitor, **CC** on a DMR system is the *color code* (a value from 0 to 15); the **Control channel** field in Trunking is a frequency. The color code, slot number, talkgroup ID and radio ID describe different parts of a call.

## Try clear DMR voice without hardware

1. Save the upstream synthetic DMR [I/Q data](https://raw.githubusercontent.com/arancormonk/dsd-neo/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/tests/fixtures/iq/dmr_voice_synth.iq) and its [JSON sidecar](https://raw.githubusercontent.com/arancormonk/dsd-neo/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/tests/fixtures/iq/dmr_voice_synth.iq.json). This models a clear repeater voice call, with slot 1 active and slot 2 idle.
2. In desktop Chrome or Edge, use **Monitor → Source → I/Q replay** and load the two files. Set **Decode → Mode** to **DMR** and select **Start decode**.
3. Look for slot 1 and talkgroup **TG 100** in **Calls**. The decoder log can also show color code 2. This checks the recorded voice path; it doesn't test live reception or channel changes.

Packages built from the [headless receiver prerelease](HEADLESS_RECEIVER.md#set-up-lan-and-play-a-first-call) include the same synthetic DMR replay for checking Remote playback before starting fixed-channel reception.

## Receive a conventional Tier II channel

To listen to several fixed conventional DMR channels through one dongle, use [RTL-SDR Multi-VFO](RTL_SDR.md#listen-to-fixed-dmr-channels-with-multi-vfo).

1. Identify an authorized channel with clear traffic. With an [RTL-SDR](RTL_SDR.md#connect-an-rtl-sdr-over-webusb), enter the simplex or repeater output frequency. With [line-in or SDR++ audio](RTL_SDR.md#microphone-line-in-or-virtual-audio), tune the upstream receiver first and feed DSDWeb unprocessed discriminator audio.
2. Choose **DMR** and select **Connect**. Leave trunk following off. Wait for an active call; a quiet channel need not show a call or play audio.
3. Compare the detected slot, color code and talkgroup with the expected traffic. If a carrier appears without calls, check the frequency and decoder mode, then check signal quality or the upstream audio level and polarity.

## Follow a compatible Tier III site

1. Gather the active control-channel frequency and the site's logical channel numbers (LCNs) and corresponding frequencies for your authorized system. A list of frequencies alone does not tell you which channel number a grant refers to.
2. In **Channel maps**, choose **New empty map**, or import a [dsd-neo channel-map CSV](https://github.com/arancormonk/dsd-neo/blob/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/examples/dmr_t3_chan.csv). Use your site's channel numbers and frequencies; the example is a format reference. A **Group list** can label talkgroups or limit following when **Follow listed** is enabled. A group list cannot replace the channel map.
3. Choose **DMR**, tune a live **RTL-SDR** or tunable [Network bridge](RTL_SDR.md#network-bridge-input) to the control channel, and select **Connect**. Check **System & site** and the **Event log** for control data. No speech is expected from monitoring control alone.
4. In **Trunking**, select the channel map and any group list, choose **Apply lists**, and select **Enable trunking**. Look for **Monitoring control** and then **Following voice** when a supported grant arrives. Check the voice frequency, slot and talkgroup against the map and your follow policy.

### Trunking inside one capture span

- **In-band follow** uses a single decoder. It can move to a voice channel inside the captured spectrum without retuning the dongle; an out-of-span channel still uses the hardware retune path. Set **In-band follow** before the next decode starts.
- **Simultaneous trunking** is an opt-in mode for the main RTL-SDR receiver. While stopped, tick **Simultaneous trunking** below **Decode → Mode**, set the control frequency and use manual PPM correction. Select the site's map and check **Span plan** in **Channel maps** before connecting. One decoder stays on control, and **Voice decoders** shows the assignments for in-span voice. The tuner stays fixed; an out-of-span grant won't retune it.

## What has been verified

- Browser replay tests check DMR voice. The upstream control sample named `dmr_t3_cc` is identified as **Connect Plus** in the [browser test](https://github.com/ilazim/DSDWeb/blob/main/tests/e2e/app.spec.ts); it is a DMR control example, not an on-air ETSI Tier III proof. A separate [synthetic engine test](https://github.com/ilazim/DSDWeb/blob/main/tests/engine.test.mjs) exercises mapped Tier III and Connect Plus grants.
- In [live fixed-span QA](https://github.com/ilazim/DSDWeb/issues/34#issuecomment-7881076635), a DMR receiver continued decoding control while receiving clear voice at an unchanged tuner center. [A separate live check](https://github.com/ilazim/DSDWeb/issues/53#issuecomment-7881076665) verified that two listeners received only the clear audio their roles allowed. Overlapping voice on distinct carriers was verified separately in synthetic replay; vendor variants and channel plans can behave differently.

[DMR Association standards overview](https://www.dmrassociation.org/dmr-standards.html) · [DSDWeb trunking and lists](TRUNKING_AND_LISTS.md) · [If control decodes but voice doesn't follow](TROUBLESHOOTING.md#control-decodes-but-voice-doesnt-follow)
