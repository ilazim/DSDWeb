# Trunking and lists

Trunking follows voice grants. It needs a live source (RTL-SDR, or a network bridge with tuner control or rigctl) and, for voice channels, channel maps and group lists.

This guide describes the desktop browser receiver. The [headless receiver](HEADLESS_RECEIVER.md) has a verified fixed-channel DMR path with an explicit color code and talkgroup. Its Remote grants do not expose tuner or trunking controls.

## Trunking block

- **Enable trunking** / **Disable trunking**.
- Status: Off, Acquiring control, Monitoring control, Following voice.
- Readout: Control channel, Voice channel, and the voice channel path (In span (no retune) or Retuned).
- **Release hold** releases the hold.

## Channel maps and group lists

- Channel maps: create (new empty map), rename, export CSV, delete, import CSV, edit rows, and the span plan. Select the active map in the Trunking block.
- Group lists: select **New group list**, enter a **Group list name**, **First talkgroup ID**, and an optional **Talkgroup name**, then select **Save group list**; the new list is selected. You can also import CSV, filter, and edit rows (Allow, Block, Encrypted lockout).
- **Apply lists** queues the selected channel map and group list to the decoder. Enabling trunking with a map or group list applies them.

## Follow policies

- **Follow listed** - follow only listed talkgroups (needs a group list).
- **Skip encrypted** - skip encrypted calls without a key.
- **Mute encrypted** - mute encrypted audio (on by default).

Policies are read when the decoder starts; changes apply on the next start.

## In-band follow

**In-band follow** moves to voice channels inside the captured span without retuning the dongle; channels outside the span still retune. Applies on the next start.

With an RTL-SDR in P25 Phase 1, P25 Phase 2 or DMR mode, opt in to **Simultaneous trunking** in the Source panel. Tune to the control channel before connecting; the tuner stays fixed and uses manual PPM correction. For P25 Phase 1, choose C4FM or CQPSK / simulcast modulation. The setting is disabled while a decode is running.

## Tuner controls

For RTL-SDR: frequency, gain, PPM, bias tee and sample rate (see Quick start). For a network bridge: tune the bridge from its fields, and use rigctl for trunking (see [Local bridge](../../bridge/README.md)).
