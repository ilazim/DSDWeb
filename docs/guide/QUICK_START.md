# Decode P25 in a browser without radio hardware

Decode a short P25 radio sample in your browser. You don't need an account, an antenna, or USB or microphone permission.

## Replay your first call

1. Open [DSDWeb](https://dsdweb.inteser.xyz/) in desktop Chrome or Edge. Windows 10/11 is the primary target. On a phone, the web app opens the Remote client for an existing receiver.
2. Save the P25 Phase 1 [I/Q data file](https://raw.githubusercontent.com/arancormonk/dsd-neo/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/tests/fixtures/iq/p25p1_c4fm_vc.iq) and [matching JSON sidecar](https://raw.githubusercontent.com/arancormonk/dsd-neo/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/tests/fixtures/iq/p25p1_c4fm_vc.iq.json) linked from the project README. Use **Save link as** if the browser displays the JSON instead of downloading it.
3. In **Monitor → Source**, set **Input** to **I/Q replay**. Load the `.iq` file under **Data** and the `.iq.json` file under **Sidecar**. Under **Decode → Mode**, choose **P25 Phase 1**.
4. Select **Start decode**. Look for the call in **Calls** or **Event log**. If you need to adjust playback, check volume and mute in **Audio**. The sample is short; start it again after **Replay complete** to hear another pass.

![DSDWeb Monitor in Graphite showing a Phase 1 replay, the signal plots and a decoded call](../screenshots/gallery/web-monitor-graphite.png)

## Pick your next step

- [Set up RTL-SDR, a microphone or line-in, or a network source](RTL_SDR.md).
- [Decode conventional DMR or follow a Tier III site](DMR.md).
- [Understand P25 Phase 1, Phase 2 and trunk following](P25.md).
- [Share a receiver with a browser or phone](RECEIVER_SHARING.md) or [join with native Android Remote](ANDROID.md).
- [Try the headless receiver prerelease](HEADLESS_RECEIVER.md) for local reception or a synthetic DMR replay shared with an invited listener.
- [See the other decode presets and input requirements](PROTOCOLS.md).
- [Troubleshoot replay, reception and pairing](TROUBLESHOOTING.md).

For a WAV recording of the original digital signal, choose **WAV file** instead. DSDWeb needs discriminator audio or I/Q samples; a recording of speech that has already been decoded is playback audio. Use clear test signals or traffic you are allowed to receive, and check local rules before recording or sharing it.

[Repository operating guide](README.md) · [Source and supported features](../../README.md) · [Upstream fixture provenance](https://github.com/arancormonk/dsd-neo/blob/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/THIRD_PARTY.md#test-fixtures)
