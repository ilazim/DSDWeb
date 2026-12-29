# Operating the Monitor

The Monitor tab shows the current decode and its controls. Other tabs: Channel maps, Talkgroups, Heard, Map (radio positions), Recordings and Keys. See [Trunking and lists](TRUNKING_AND_LISTS.md) for trunking and lists.

The [headless receiver](HEADLESS_RECEIVER.md) runs without a Monitor tab. Its operator starts reception or replay from a local shell, and invited listeners use Remote.

## Top bar

The top bar shows the wordmark, the section tabs, the phase indicator, the device, the UTC clock, the theme picker and the keyboard shortcuts button.

## Panels

- **Source** - the input source and its settings; start and stop the decode.
- **System readout** - the current system name and identity, for example a system name with a site identity, and the frequency.
- **Spectrum and scope plots** - spectrum, waterfall, constellation and eye diagram, with control channel and voice channel markers. Toggle the plots with the Plots button in the status bar.
- **Quality** - SNR, Auto-PPM (tracking or locked), and FEC statistics.
- **Link** (RTL-SDR only) - requested and tuned center frequency, bytes read and dropped, and reopen count.
- **Event log** - filter All events, Text messages, Talker aliases, GPS events, the category rows (Other, Status, Voice, Data, Control, System), and Decoder log.
- **Recording** - the capture toggle "Record decoded calls"; stored calls are kept in browser storage (64 MiB cap). Open **Recordings** to play, download or delete a saved call. To delete several, select the recordings, choose **Delete selected** and confirm. Remote listeners cannot delete host recordings.

## Keyboard shortcuts

- Space starts or stops (or connects the selected input).
- M toggles mute.
- + / - changes volume by 5%.
- H holds the first active group call.
- S skips the first active group call.
- ? shows the shortcuts dialog.

## Themes

Light, amber and red, plus dark themes: Graphite (the default), Steel, Phosphor, Warm night, High contrast, Dark (classic), OLED dark and OLED red. Pick a color theme in the top bar, or choose System to follow the operating system.

## Audio output

Voice playback uses an AudioContext and the engine's audio output; volume and mute are available. See [Worker API and audio playback](../../packages/engine/AUDIO.md).

## Keys

Key profiles stay on this device and never sync. See [Device-only radio keys](../../packages/keys/README.md).
