# Trunking and lists

Trunking follows voice grants. It needs a live source (RTL-SDR, or a network bridge with tuner control or rigctl) and, for voice channels, channel maps and group lists.

## Trunking block

- **Enable trunking** / **Disable trunking**.
- Status: Off, Acquiring control, Monitoring control, Following voice.
- Readout: Control channel, Voice channel, and the voice channel path (In span (no retune) or Retuned).
- **Release hold** releases the hold.

## Channel maps and group lists

- Channel maps: create (new empty map), rename, export CSV, delete, import CSV, edit rows, and the span plan. Select the active map in the Trunking block.
- Group lists: import CSV, filter, and edit rows (Allow, Block, Encrypted lockout).
- **Apply lists** queues the selected channel map and group list to the decoder. Enabling trunking with a map or group list applies them.

## Follow policies

- **Follow listed** - follow only listed talkgroups (needs a group list).
- **Skip encrypted** - skip encrypted calls without a key.
- **Mute encrypted** - mute encrypted audio (on by default).

Policies are read when the decoder starts; changes apply on the next start.

## In-band follow

**In-band follow** moves to voice channels inside the captured span without retuning the dongle; channels outside the span still retune. Applies on the next start.

## Tuner controls

For RTL-SDR: frequency, gain, PPM, bias tee and sample rate (see Quick start). For a network bridge: tune the bridge from its fields, and use rigctl for trunking (see [Local bridge](../../bridge/README.md)).
