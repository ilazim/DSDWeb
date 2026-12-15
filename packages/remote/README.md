# Remote access core

`@dsdweb/remote` is the transport-independent core of [remote access](../../docs/remote-access.md):
the wire protocol, roles and the host-side filter, device identity and trust, signaling, and the
WebRTC wrapper. It has no UI. Everything runs in the browser (WebCrypto, IndexedDB, `RTCPeerConnection`)
and in Node for tests.

## Layout

| File | Purpose |
| --- | --- |
| `protocol.ts` | Message envelopes, zod schemas, size limits, encode/decode |
| `permissions.ts` | Permission names, role schema, built-in roles, talkgroup rules |
| `filter.ts` | Pure host filter: which topic frames, fields, history items and commands a role may have |
| `identity.ts` | ECDSA P-256 keys in IndexedDB, signing statements, safety number |
| `host.ts`, `client.ts` | `HostConnection` and `ClientConnection`: handshake, enforcement, requests |
| `signaling.ts` | `SignalingAdapter` interface and the manual (QR / copy-paste) adapter |
| `peer.ts`, `channel.ts` | `RTCPeerConnection` wrapper (`createClientOffer`, `acceptOffer`) and the `Channel`/`Link` abstraction |
| `audio/` | Per-client audio mix, gating, delay line, Opus track negotiation, client playback |
| `testing.ts` | In-memory link pair for tests |

## Message types

Every message is a JSON text frame `{ "v": 1, "type": ..., }`. Objects are strict: an unknown field,
an unknown type or another version is an error. Reliable-channel messages are at most 128 KiB (UTF-8),
spectrum frames at most 16 KiB. A malformed or oversized frame closes the connection.

| Type | From | Content |
| --- | --- | --- |
| `hello` | client | Device public key, client nonce, optional display name |
| `host_hello` | host | Host public key, host nonce, signature over the connection (see below) |
| `auth` | client | Signature that binds the device key to this connection |
| `ready` | host | The role name and permissions that apply |
| `live` | host | `topic` (`status`, `system`, `call`, `event`, `metrics`, `quality`, `positions`) and the filtered frame |
| `spectrum` | host | Spectrum, waterfall or constellation row, on the unreliable channel |
| `request` / `reply` | client / host | Control command with an id, and its result or error |
| `history` / `history_page` | client / host | A page of `events` or `recordings`, at most 200 items |
| `error` | host | Protocol or permission error, optionally for a request id |
| `ping` / `pong` | both | Liveness |

Error codes: `bad_message`, `unsupported_version`, `too_large`, `unauthorized`, `denied`, `unknown_command`,
`invalid_params`, `busy`, `failed`, `timeout`, `closed`.

## Roles

| Permission | Owner | Operator | Listener | Monitor | Feed |
| --- | :-: | :-: | :-: | :-: | :-: |
| `live.view` | ✓ | ✓ | ✓ | ✓ | |
| `live.spectrum` | ✓ | ✓ | | ✓ | |
| `audio.listen` | ✓ | ✓ | ✓ | | ✓ |
| `audio.talkgroups` | ✓ | | | | ✓ |
| `audio.decrypted` | | | | | |
| `audio.record` | ✓ | | | | |
| `history.events` | ✓ | ✓ | | | |
| `history.recordings` | ✓ | ✓ | | | |
| `control.tune` | ✓ | ✓ | | | |
| `control.trunking` | ✓ | ✓ | | | |
| `control.lists` | ✓ | | | | |
| `control.session` | ✓ | | | | |
| `members.manage` | ✓ | | | | |

`audio.decrypted` is in no built-in role; the owner grants it with a custom role. A role may also carry a
talkgroup list, a listener delay and a receiver list (parsed by `parseRole`, applied by the callers).
`audio.talkgroups` with no list allows no talkgroup.

## What the host filter does

`filterFrame(role, topic, data)` decides what leaves the host; it is pure and deny-by-default.

- A topic needs its permission (`live.view`; `call` also reaches roles with only `audio.listen`, reduced to the talkgroup label).
- Only listed fields are copied. A field the engine adds later stays on the host until it is listed in `filter.ts`.
- Calls, event rows and history items outside the role's talkgroups are removed. Positions carry no talkgroup, so limited roles get none.
- Key material never leaves, for any role: any field whose name looks like key material is dropped at any depth, and no command can load, set or read keys.
- Encrypted calls and recordings need `audio.decrypted`.
- Spectrum needs `live.spectrum` and is dropped, not queued, when the channel is congested.
- `decideCommand(role, command, params)` allows a command only if it is in the table, the role has its permission, and its params match exactly. Unknown commands, including `subscribe`, `list_commands` and anything key-related, are refused for every role.
- A command reply is reduced to `cmd` and `status`; `get` replies are filtered like live frames. Failures say only `command failed`.

The host re-checks the role when a command finishes, so a role change or a closed connection takes effect at once (`updateRole`).

## Trust flow

1. The host has an identity key and each client device has its own, generated with WebCrypto as ECDSA P-256 and
   **non-extractable**, stored as a `CryptoKey` in IndexedDB (`openIdentity`). The invite carries the host's public key
   (shown as a short fingerprint and QR code).
2. Signaling moves the offer and answer. It is not trusted. Each side takes the other's DTLS fingerprint from the SDP it received
   (`fingerprintFromSdp`; exactly one sha-256 value is required).
3. Over the open channel, the client sends `hello` with its key and a fresh nonce.
4. The host replies with `host_hello`: its key, a fresh nonce, and a signature over its own DTLS fingerprint, both nonces and both keys.
   The client checks that the key equals the **pinned** key and that the signature covers the fingerprint it saw
   in the SDP. A different host key or a man in the middle on signaling (a different certificate) fails here.
5. The client signs both fingerprints, both nonces and both keys (`auth`). The host verifies it with the key from `hello`, then asks
   `authorize(clientKey)` for the role. Unknown devices and bad signatures are refused and logged.
6. Both sides can show the **safety number** (`safetyNumber`, five groups of four digits, identical on both sides) to compare
   out of band. Signed statements use length-prefixed fields and a context string per direction, so a host signature is never
   valid as a client signature and nothing replays into another session.

Nothing is sent to a client before step 5 completes. A connection that does not finish the handshake in 10 s is closed.
Account tokens are never part of the protocol.

## Signaling

`SignalingAdapter` has `offer()` for the client and `listen()` for the host. `ManualSignaling` needs no network: connection
codes are `dsdweb1.` followed by deflated JSON as base64url (at most 16 KiB, decompression capped). The client shows the offer code
(text or QR code), the host's `accept(code)` returns the answer code to show back. ICE gathering is complete before the code is
made, so no further messages are needed. The Supabase Realtime adapter (internet mode) implements the same interface; see below.

## WebRTC

`createClientOffer()` opens a reliable ordered channel `live` (live data, control, history) and an unreliable `spectrum` channel.
`acceptOffer(offer)` accepts only those two labels and closes others. Both return a `Link` for `HostConnection` and
`ClientConnection`; `createPeer` can replace `RTCPeerConnection`, and `testing.ts` gives an in-memory pair for unit tests.
Audio tracks are added after the handshake (see Audio below), so the first offer carries only data channels.

## Audio

`src/audio/` mixes the decoder's PCM per client and sends it as an Opus WebRTC track. No UI.

Host: `const audio = new HostAudio()`, then `const { onPcm } = bindEngineAudio(engine, audio)` and `engine.start({ ..., onPcm })`,
then `audio.attach(connection)` for each `HostConnection` (it returns a detach function; closing the connection detaches too).
Client: `new ClientAudio(connection)`, `resume()` from a gesture, `volume`, `muted`, `await stats()`, `onPlaying(...)`.

Path: engine `onPcm` (8 kHz s16, mono or stereo) → one resample to 48 kHz mono float and 20 ms framing for everybody →
per client: gate check, delay line, one `AudioData` write into a `MediaStreamTrackGenerator` track (an `AudioContext` destination
where the generator does not exist) → the browser's Opus encoder (mono, DTX, 32 kb/s cap). The track is added by in-band
renegotiation (`rtc` messages) once the role is known; a role without `audio.listen` never gets an audio m-line.

Cost per extra client: one gate check and a shared reference per frame, a bounded queue, one 20 ms write and one Opus encoder
(about 32 kb/s while speaking, near zero with DTX in silence). The samples are not copied per client.

Gating (`audio/gate.ts`, applied in `ClientMix`, which only the host runs; the client cannot ask for more):
- no `audio.listen`: no track, nothing queued;
- `audio.talkgroups`: only listed talkgroups (no list means none), judged by the call the decoder reports per slot when the block arrives;
- encrypted calls need `audio.decrypted`; `mutedTalkgroups` of the role are silent;
- audio with no known call is not passed; one disallowed slot silences the whole block, since stereo output can repeat one slot on both channels;
- the role's `delaySeconds` (0 to 120) is a bounded delay line: queued audio never exceeds the delay plus 2 s, at most 20 000 frames; the gate is checked again when a frame leaves, so a role change applies to queued audio.

The `audible` message tells the client which calls are in the audio it hears now. The host sends it when the matching audio leaves
(after the delay), and `HostConnection.publishAudible` refuses calls the role may not hear.

## Host service and pairing (LAN mode)

| File | Purpose |
| --- | --- |
| `invite.ts` | `dsdweb-invite1.` text: host key, role, name, id, expiry, signed by the host key. Edits are rejected; the signature detects damage, it does not prove who handed the invite over, so hand it over in person or by QR |
| `pairing.ts` | `dsdweb-pair1.` offer code: WebRTC offer plus device key, name and invite id, signed by the device key and bound to one host key |
| `host-db.ts`, `members.ts`, `audit.ts` | IndexedDB stores for members, invites (one use, expiry) and the audit log (capped at 2000 rows) |
| `host-service.ts` | `HostService`: review and approve pairings, attach links, publish telemetry and spectrum, remove or disconnect members |
| `spectrum.ts` | 256-bin peak downsampling and one-byte-per-bin encoding |

What is checked where: the host reads a device's role from the member store when the device proves its key (`authorize`), and only the
key that was approved for that link is let in. Removing a member closes its connections first and then deletes the record. Sharing off
closes everything. Spectrum goes only to roles with `live.spectrum`, at most 10 frames a second.

## Tests

`vitest run packages/remote` covers the protocol, filter, identity and session behavior (tampering, replay, wrong keys).
`tests/e2e/remote.spec.ts` connects two browser contexts through the manual codes and checks that a Listener gets call frames
but no control, and that the host refuses denied commands.

## Internet signaling

`RealtimeSignaling` (`realtime-signaling.ts`) implements `SignalingAdapter` over a Supabase Realtime **private** channel `remote:<server id>`. The client sends its signed pairing offer (the same `dsdweb-pair1.` text, bound to the pinned host key) as an `offer` broadcast and waits for an `answer` addressed to its device key. Only those two events are used, and they carry session descriptions with their ICE candidates: no radio data. Presence (`kind`, `name`, key) gives the host's online status and the online members; entries that do not match the schema are ignored.

Nothing here trusts the channel. The host ignores offers that are malformed, repeated, for another host or altered; `HostService.serveSignaling` answers only a device that the account directory lists as a member, adds it to its local store with the directory's role, and the signed handshake in `attach` still has to pass. The client takes only the answer for its own request, and the handshake checks the host key pinned from the invite, so a signaling server cannot stand in for the host.