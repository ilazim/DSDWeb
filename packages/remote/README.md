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
| `health` | host | Selected receiver, whether its decoder is running, input kind, age of last decode, and hidden-tab throttling flag |
| `receiver` / `receivers` | client / host | Receiver selection request (answered by `reply`), and the permitted choices with the current selection |
| `report` | client | Client-measured audio delay and percent of concealed samples for the host dashboard |
| `spectrum` | host | Spectrum (`spectrum`/`waterfall`), constellation or eye frame, on the unreliable channel |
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
| `live.encryption` | ✓ | ✓ | | | |
| `audio.listen` | ✓ | ✓ | ✓ | | ✓ |
| `audio.talkgroups` | | | | | ✓ |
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
talkgroup list, a listener delay and a receiver allowlist. All clients start on `main`. Choosing another receiver
requires `control.session` and, if the role has an allowlist, that receiver's ID. The host rechecks access when the role
or receiver list changes. A client loses access to a removed or newly disallowed receiver immediately and returns to `main`.
`audio.talkgroups` with no list allows no talkgroup.

## What the host filter does

`filterFrame(role, topic, data)` decides what leaves the host; it is pure and deny-by-default.

- A topic needs its permission (`live.view`; `call` also reaches roles with only `audio.listen`, reduced to the talkgroup label).
- Only listed fields are copied. A field the engine adds later stays on the host until it is listed in `filter.ts`.
- Calls, event rows and history items outside the role's talkgroups are removed. Positions carry no talkgroup, so limited roles get none.
- Key material never leaves, for any role: any field whose name looks like key material is dropped at any depth, and no command can load, set or read keys.
- Encrypted audio and recordings need `audio.decrypted`. **Identifying an encrypted call on the live stream needs `live.encryption`, a separate permission: `audio.decrypted` lets a role hear it, nothing more.**
- Every role that receives `call` frames learns, as `encrypted` and `decrypted` counts with no identity, that encrypted calls are on the air inside its talkgroup limits and receive selection (muted talkgroups are respected for audio-only roles). Only `enc === true` counts; an unknown call is never announced. A role without `live.encryption` gets nothing else about them: no slot, call id, talkgroup, radio, label, algorithm or key id, whether it holds `audio.decrypted` or not. `decrypted` counts the ones whose audio that client is actually given (a key applied, `audio.listen`, `audio.decrypted`, in scope, a mode that carries audio).
- The `audible` message follows the same split. Without `live.encryption`, a call that is encrypted is not listed; the message carries `encrypted: n`, the number of audible encrypted calls with a key applied, so a role in Audio only mode (no `call` frames) still learns that an encrypted call is playing and decrypted. Clear calls are listed as before.
- `live.encryption` ("Encryption metadata") adds the call itself for encrypted calls: the same slot fields a clear call shows, plus `enc_alg` (0-255) and `enc_kid` (0-65535) for roles with `live.view`. A holder without `live.view` gets only the audio slot fields, so never a radio ID or name. It does not allow listening.
- Live `event` rows that are encrypted, and the followed voice channel in `status` and `system` (`vc_freq_hz`, `trunk_tuned`), need `live.encryption` too. **Not changed by this work:** history events and recordings still follow `audio.decrypted` (and their own `history.*` permissions), so a role with `audio.decrypted` and `history.events` can still read identifiers of encrypted calls from history. That was out of scope and is called out in the pull request.
- Each encrypted call a role can see carries `decrypted`. It is true only when the decoder applied a key to the call's frames and this client's role, scope and bandwidth mode deliver its audio; otherwise it is false and no audio for that call reaches any client. It says a key is applied, not that the audio is intelligible: a wrong key decrypts to noise and is still green.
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
- the role's `delaySeconds` (0 to 120) uses a bounded delay line. Role edits immediately discard newly forbidden frames from both the delay line and the ready queue. Pending frames that are still allowed cannot play before their arrival time plus the new delay.

The `audible` message tells the client which calls are in the audio it hears now. The host sends it when the matching audio leaves
(after the delay), and `HostConnection.publishAudible` refuses calls the role may not hear.

## Host dashboard and receivers

The Share tab lists the authenticated clients, their bandwidth mode, selected ICE route and RTT, outgoing Opus bitrate,
and client-reported delay and concealment. It also shows the tab's Wake Lock and timer lag, plus each receiver's
decoder state, audio ring fill and dropped frames. The host requests a screen Wake Lock while sharing and retries when
the tab becomes visible. Health goes to clients on connect, on receiver changes and periodically while sharing.

The main receiver is configured in Monitor. In Share, **Add receiver** opens the same source controls for another
independent decoder session (including a second USB device, bridge or I/Q replay). Each added receiver has an ID that
stays with it while it exists; deleting it and adding another gives the replacement a new ID, even if the label matches.
The role editor lists current receivers by label and ID, and marks old grants as unavailable. Switching between Share and
Monitor leaves those receivers running. Telemetry, spectrum, history, PCM gating/delay and control locks all follow the
selected receiver. After the host announces receiver choices, the client accepts unordered spectrum frames only when
their receiver ID and selection number match the latest reliable announcement. A connection that only serves the main
receiver can still use the original spectrum envelope.

## Host service and pairing (LAN mode)

| File | Purpose |
| --- | --- |
| `invite.ts` | `dsdweb-invite1.` text: host key, role, name, id, expiry, signed by the host key. Edits are rejected; the signature detects damage, it does not prove who handed the invite over, so hand it over in person or by QR |
| `pairing.ts` | `dsdweb-pair1.` offer code: WebRTC offer plus device key, name and invite id, signed by the device key and bound to one host key |
| `host-db.ts`, `members.ts`, `audit.ts` | IndexedDB stores for members, invites (one use, expiry) and the audit log (capped at 2000 rows) |
| `host-service.ts` | `HostService`: review and approve pairings, attach links, publish telemetry and spectrum, remove or disconnect members |
| `spectrum.ts` | 256-bin peak downsampling and one-byte-per-bin encoding; bounded, peak-scaled constellation (128 points) and eye (512 newest samples) frames |

What is checked where: the host reads a device's role from the member store when the device proves its key (`authorize`), and only the
key that was approved for that link is let in. Removing a member closes its connections first and then deletes the record. Sharing off
closes everything. Spectrum goes only to roles with `live.spectrum`, at most 10 frames a second.

## Tests

`vitest run packages/remote` covers the protocol, filter, identity and session behavior (tampering, replay, wrong keys).
`tests/e2e/remote.spec.ts` connects two browser contexts through the manual codes and checks that a Listener gets call frames
but no control, and that the host refuses denied commands.

## Internet signaling

`RealtimeSignaling` (`realtime-signaling.ts`) implements `SignalingAdapter` over Supabase Realtime **private** channels, **one per member**: `remote:<server id>:<user id>`. A Realtime policy lets only that user and the server's owner join it, so members never see each other's offers or ICE candidates (issue #54). The client joins only its own channel, sends its signed pairing offer (the `dsdweb-pair1.` text, bound to the pinned host key) as an `offer` broadcast, repeats it every 4 s until answered, and waits for an `answer` addressed to its device key. The host joins the channel of every account in the directory (`setMembers`, refreshed every 10 s and on any change) and reports the account of the channel an offer came on. Only offers and answers are broadcast, and they carry session descriptions: no radio data. Presence gives the host's online status and the online members; entries that do not match the schema are ignored.

Nothing here trusts the channel. The host ignores offers that are malformed, repeated, for another host or altered. `HostService.serveSignaling` answers an offer only if the **directory** lists that device key for the account of the channel it arrived on. The directory (`buildDirectory`) is built on the host from the account rows and lists a device only when its key proof verifies for exactly one account with a membership in force and a role that is built-in or validates. The connection then still has to pass the signed handshake in `attach`, which asks the directory again.

## Device key proof

Postgres cannot verify P-256 signatures, so the database stores the proof and the **host verifies it**. When a device redeems an invite it signs `SHA-256(token) + account id + device key` (`signDeviceClaim`); when a member adds another device it signs `server id + account id + device key`. `remote_devices` keeps key, proof and claim; the database checks only their shape and computes the token hash itself. `deviceHolder` counts a row only when the signature verifies for that key and account, so registering someone else's public key first (the #54 attack) gives the attacker a row that never verifies and does not block the real device. A proof cannot be moved to another account, invite or server. If two accounts both have valid proofs for one key (only its owner could have signed both), nobody holds it.

## Roles, control lock and revocation

- **Custom roles** (`roles.ts`): the owner picks any of the 13 permissions, a talkgroup list, muted talkgroups and a listener delay of 0 to 120 s. `parseCustomRole` is strict (unknown fields, unknown or duplicate permissions, bad ids and built-in ids are refused). Built-in roles are read-only templates. LAN roles live in the host's IndexedDB (`RolesStore`, at most 20); internet roles in `remote_roles` (at most 25 per server, built-ins protected by policy). `resolveMemberRole` is deny-by-default: a role that is missing or does not validate gives no access. `audio.decrypted` is never added; it is on only when the owner ticks it, with a warning. Saving a role applies it to open connections at once.
- **Control lock** (`lock.ts`): one holder per receiver; the first decoder control command takes a free lock, others get `locked`. `HostConnection` checks it right after `decideCommand`. Receiver selection changes only that client's session and does not require holding either receiver's lock. A client may request the lock (the holder sees it), release it, and a role with `members.manage` and a control permission may take it over; the host's owner can release or take it in the Share tab. It lapses after 60 s without a control command. Every change (`lock_acquired`, `lock_requested`, `lock_released`, `lock_taken`, `lock_expired`) is audited. Roles without a control permission get no lock state and cannot use the lock messages.
- **Revocation** (`HostService.recheck`): on a timer (30 s, never more than 60 s) and on every directory change, each open connection is checked against the member store, guest expiry, the custom role and, for internet members, the account directory. Revoked and expired members are disconnected and removed (`revoked`, `guest_expired` audit rows); a changed role applies in place; an unreachable directory closes internet connections after three failed rounds.
- **Audit log**: filter by event type, member and time (`AuditLog.query`), export as JSON or CSV (cells that start with `=`, `+`, `-`, `@` are defused). The cap of 2000 rows is unchanged.
