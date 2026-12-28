# Remote access and client apps

This describes receiver sharing for the browser host, the clients and the private [headless receiver](guide/HEADLESS_RECEIVER.md).

## Goal

A DSDWeb receiver (the **host**) can be shared with invited **clients**. A browser receiver can let clients see live data, hear audio, browse history or control the receiver, depending on their role. The headless receiver offers view or clear-audio access. Radio data, audio and history travel over encrypted WebRTC between host and client. Production uses direct WebRTC paths with STUN and has no TURN relay; if it can't find a direct route, the connection can fail. Hosted signaling or the local HTTPS bridge helps the peers connect.

Decoding stays on the receiver. Use the [web Remote client](guide/RECEIVER_SHARING.md#join-and-listen) or the
[published Android 0.5.0 debug prerelease](guide/ANDROID.md).

## How it works

1. **Host.** The full web app runs in desktop Chrome or Edge. **Share this receiver** uses a browser identity key stored in IndexedDB. The headless receiver prerelease uses native dsd-neo and a dedicated Chromium profile for the same signed Remote protocol; a trusted local operator manages the grant and decode session from the CLI.
2. **Finding each other (signaling).** Host and client exchange connection offers through a replaceable signaling adapter (new package `@dsdweb/remote`):
   - **Internet mode:** for a browser host, the owner registers the receiver in the browser and issues a key, link or QR. A headless operator [provisions its existing identity explicitly](../server/lan/provision-hosted.md) and issues a dual-route key locally. Both paths use a private Supabase mailbox without client sign-in. Existing account members can still use their private Realtime channels with a signed-in legacy browser host.
   - **LAN mode:** no accounts and no internet. The [local HTTPS bridge](../bridge/README.md#one-step-lan-invites) exchanges connection details. A client starts the connection by scanning or pasting the owner's invite.
   - Signaling carries no radio data.
3. **Connection.** WebRTC, with DTLS/SRTP encryption.
   - Public STUN finds routes through home routers.
   - On the same LAN, the HTTPS bridge can pair devices without internet. Local network isolation can prevent a direct connection.
   - Production has no TURN relay; the preview can gather optional relay candidates alongside direct candidates for approved receivers (see [Relay](#relay-turn-on-a-dedicated-vm)).
4. **Trust, without trusting our servers.**
   - The host signs its connection fingerprint with its identity key. Clients pin that key from the invite, which shows a short code and a QR code. A tampered signaling server can't impersonate the host.
   - Each client device gets its own key when it joins and signs a challenge bound to the connection.
   - Account tokens are never sent to a host.
5. **Enforcement on the host.** Every message is filtered by the client's role before it leaves the host, and every command is checked against the role's permissions. The client UI hides what a user can't do, but the host decides.

### Unified receiver invites and phone sharing (opt-in)

Share one link, QR code or `dsdweb-invite2.` key. Open or scan the link, or enter the key in the
web app. A valid key starts the connection automatically. For a cold offline client, open the
bridge-served app and enter the same key. The app tries the verified LAN bridge, then hosted direct;
supported browser preview deployments can also use optional TURN. The headless receiver only uses
direct media. Denial or host identity mismatch stops the attempt. The running receiver enforces the
grant, including its use limit, expiry and revocation.

To issue from a phone with a compatible browser receiver, first use the local Share panel to create a one-use
unified invite with the built-in **Owner** role for that phone. After the phone connects to that
receiver, **Share an invite** asks the same host to issue a guest invite. Operator, Listener, and
custom roles cannot issue. The phone can issue for the non-owner built-in roles; use the local
Share panel to grant Owner access, use a custom role, or revoke a guest invite. Revoking the
phone's Owner grant ends its ability to issue. Previously issued guest invites have their own
expiry and revocation. No signing key or host mailbox credential leaves the receiver.

The headless CLI issues one active single-device grant for view or clear listening. Headless grants do not include phone invite issuance, remote controls or recording permission. See [headless receiver setup and operations](guide/HEADLESS_RECEIVER.md).

#### Native client interoperability

- `packages/remote/src/invite.ts` defines `dsdweb-invite2.` plus unpadded base64url JSON: `v=2`,
  `h` pinned host key, `r` role, `l` label, `i` invite ID, `e` expiry (epoch milliseconds or null),
  optional `a` HTTPS bridge origin, optional `m` configured mailbox receiver UUID, and `s`.
  The existing P-256 signature covers the length-prefixed `dsdweb-remote/v2/invite` statement in
  field order `h,r,l,i,String(e),a-or-empty,m-or-empty`. A link uses `#join=<key>` on the configured
  public app (or bridge for LAN-only). Neither a link origin nor `m` selects a hosted API server.
- Use one persistent device identity scoped to the invite/receiver before selecting a route. LAN
  posts a `dsdweb-pair1.` signed offer at `/lan-pair/offer`; the first offer signs `i`, while saved
  LAN reconnect omits it. Keep the verified routes and invite ID for saved hosted reconnect.
  `packages/sync/src/receiver-mailbox.ts` defines exact request fields and replies for
  `remote_receiver_open_attempt`, `submit_offer`, `read_answer`, `cancel` and guest TURN. Hosted
  opens with the signed receiver/host and invite ID plus a fresh per-attempt credential. Use the
  existing `hostedPairingId` and signed offer implementation in `packages/remote/src/pairing.ts`;
  always prove the device and pinned host again in the authenticated peer handshake. Scope answer
  reads and cancellation to that attempt. The direct answer permits a short-lived optional guest
  TURN lookup after ICE failure; a relay offer cannot admit a different device or spend another use.
- Browser and native should fail closed on explicit denial or identity mismatch and try later
  routes only on transport failure. Do not treat a route as a new grant. Authoritative fixtures:
  `packages/remote/src/invite.test.ts`, `host-service.test.ts`,
  `packages/sync/src/receiver-mailbox-migration.test.ts`, and `tests/e2e/remote-reconnect.spec.ts`.
  The local TURN browser case checks fallback and credential configuration, not relayed media.
- The web phone uses `receiver.invite_options` and `receiver.issue_invite` inside the existing
  peer `request` / `reply` envelopes (`packages/remote/src/invite-issuance.ts`). Only a live unified
  built-in Owner grant on an enabled host can use them. Clients must probe support before offering
  issuance; native recipient interoperability does not require either command.

## What is streamed

| Stream | Content | Transport |
| --- | --- | --- |
| Live data | Status, system identity, calls, events, metrics, quality, positions (the existing decoder topics), filtered per role | Reliable data channel |
| Audio | Decoded voice as Opus, mixed per client so talkgroup limits, mutes and listener delay apply to each client separately | WebRTC audio track |
| Spectrum | Downsampled spectrum, waterfall rows and constellation (e.g. 256 bins at 5–10 fps), optional | Unreliable data channel |
| History | Event history and recordings from the host's local store, paged on request | Reliable data channel |
| Control | Requests with an ID; the host replies with the result and writes an audit entry | Reliable data channel |

**Host recordings.** Arm recording in Monitor or on an extra receiver in the host dashboard. Clients with
`history.recordings` can load pages, play a call or download its WAV from the selected receiver. The host applies
the role's talkgroup limits and mutes and requires `audio.decrypted` for protected audio (including captures
made with a key profile loaded). Legacy WAVs, client-made recordings and captures with ambiguous slot attribution
are local only. WAVs stay in the host browser's OPFS; the client pulls one bounded chunk at a time over WebRTC.
Role or receiver changes clear the recording view and cancel transfers. Files already downloaded remain with the client.

## Permissions

Permissions are enforced by the host. Browser receiver roles are sets of these:

| Permission | Allows |
| --- | --- |
| `live.view` | Current frequency, system identity, active calls and live events |
| `live.spectrum` | Spectrum, waterfall, constellation, eye |
| `live.encryption` | Encryption metadata: who is talking on encrypted calls (talkgroup, radio ID and names, slot) plus algorithm and key ID. Without it a role only sees that an encrypted call is in progress. It does not allow listening. |
| `audio.listen` | Receive audio |
| `audio.talkgroups` | Audio limited to a list of talkgroups (on top of `audio.listen`) |
| `audio.decrypted` | Decrypted audio of encrypted calls (decrypted on the host with its keys). It lets a role hear them, not see who is talking: a role without Encryption metadata is only told, anonymously, that an encrypted call is on air and whether a key is applied. |
| `audio.record` | Record received audio on the client device |
| `history.events` | Events from before the client connected |
| `history.recordings` | List, play and download the host's recordings |
| `control.tune` | Frequency, gain, PPM |
| `control.trunking` | Trunking on/off, hold, skip, lock out |
| `control.lists` | Edit the host's channel maps and talkgroup lists |
| `control.session` | Start or stop the decoder, change the decode mode, switch receivers |
| `members.manage` | Invite, change roles, remove members |

Each role also has two settings:
- **Listener delay:** 0 s by default, e.g. 30 s for a feed.
- **Receivers:** which receivers the role can use, on hosts with several.

**Never shareable:** decryption key material (keys never leave the host) and the host's account. Owners may share *decrypted audio* through `audio.decrypted`. It's off in the built-in roles until the owner turns it on.

**Built-in roles** (the owner can add custom ones):
- **Owner:** everything.
- **Operator:** live, spectrum, audio, history, tune, trunking.
- **Listener:** live and audio.
- **Monitor:** live and spectrum, no audio, no history.
- **Feed:** audio only, for chosen talkgroups, optionally delayed.

**Control lock.** One controller at a time holds the lock. Others can request it, the owner can take it over, and the lock expires after inactivity.

## Accounts, membership and invites

- Neither **internet** nor **LAN** requires an account. A browser receiver's owner credential stays in the browser that registered it; a headless receiver keeps its owner credential in a private local file. LAN stores grants and device keys locally and can use the HTTPS bridge without internet.
- Internet mode stores public receiver identity, roles, invite hashes and recipient credential hashes in Postgres. Only the matching host credential can manage a device-owned listing or take offers. The recipient gets only their own connection details. See [Supabase setup](../supabase/README.md#remote-access-internet-mode).
- **Invites:** links and QR codes, with an expiry, a use limit and a guest flag. A guest invite grants a time-limited membership that ends by itself.
- **Online status:** the hosted mailbox records receiver presence while the host polls; the browser shows live client connections for both transports. Legacy account connections use private Realtime presence.
- **Removal:** removing a member closes their connection at once and blocks reconnects.
- **Audit log:** control actions, connections and permission denials. It stays on the host and can be exported.

## Relay (TURN on a dedicated VM)

**Production has no TURN relay.** Production uses direct WebRTC with STUN. Routed networks that
require a relay remain a known limitation ([#116](https://github.com/ilazim/DSDWeb/issues/116)).

The `remote-access` preview branch adds optional self-hosted TURN relay support for receivers an
operator explicitly approves:

- No receiver gets relay credentials by default. Existing STUN and offline LAN paths remain
  available when the relay is unconfigured or unavailable.
- A browser configures optional TURN alongside its direct STUN configuration, so UDP and
  TLS-over-TCP relay candidates are gathered alongside direct candidates rather than only after a
  direct attempt fails. WebRTC prefers a direct candidate pair when available and uses a relay path
  only if it selects a relayed pair. Receiving credentials or a TURN allocation does not by itself
  mean traffic is relayed. The relay forwards only encrypted WebRTC traffic and can't read it; the
  host still enforces invites and roles.
- Account-free invites still work as a single key, link or QR.
- On preview `337de8e`, an offline same-subnet LAN check passed with the real HTTPS pairing bridge,
  no internet uplink and no ICE servers: a signed-out Listener selected a direct host/host pair,
  played the clear fixture over Opus, automatically reconnected saved access after a reload, and
  was refused after the host revoked the active invite
  ([#116 comment](https://github.com/ilazim/DSDWeb/issues/116#issuecomment-7896756682)).
- Routed/off-site browser TURN acceptance remains open ([#116](https://github.com/ilazim/DSDWeb/issues/116)).
  Default browser cases obtained relay credentials and an answer but selected no ICE candidate pair;
  an independent external test verified authenticated bidirectional TURN transport over UDP and TLS,
  but browser relay selection, playback, saved-access reconnect and revocation on routed paths are
  not yet established. A deployment-specific local-network routing issue is tracked in
  [#129](https://github.com/ilazim/DSDWeb/issues/129). Self-hosting guidance is in the
  [preview relay runbook](https://github.com/ilazim/DSDWeb/blob/remote-access/relay/README.md) on that branch.

## Clients

- **Web client.** Client mode needs WebRTC (`RTCPeerConnection`, data channels and audio), WebCrypto and IndexedDB, plus Web Audio for audio playback; it needs no WebUSB or SharedArrayBuffer. A local Firefox Listener fixture test is verified; Safari/WebKit end-to-end support, wider physical-device coverage and routed-network parity are not established.
- **Dedicated Android app.** The standalone [0.5.0 debug prerelease](guide/ANDROID.md) supports Android 8+. It is separate from mobile web. The unchanged APK was tested with a headless receiver over LAN; the separate headless receiver off-site check used a browser. See [verification scope](guide/HEADLESS_RECEIVER.md#what-has-been-verified).

## Extras

- **Alerts:** per-user rules for emergency flags, talkgroups, radio IDs or text keywords, with sound and a system notification.
- **Shared names:** clients see talkgroup names and the source radio name on the calls and events their role can view.
  On the host, open **Share → Receivers → Radio names** after decoding a radio on an identified system. Select the
  system and import or edit a dsd-neo source ID CSV (`id,name`, with optional ranges or digit patterns). Names are
  display-only and scoped to the receiver and decoded system; rows without a known scope keep their decoded aliases.
  The main receiver's lists are saved in this browser. Extra receivers and their lists last until the receiver is
  removed or the tab closes.
- **Bandwidth modes:** full, low (audio and events) or text only. Opus bitrate and spectrum rate adapt per client.
- **Host dashboard:**
  - connected clients, with role, connection type (LAN, direct or relayed), bandwidth and latency;
  - kick and ban;
  - the control-lock holder;
  - the audit log.
- **Guest and limited invites:** time-limited guests, use-count limits and invite QR codes.
- **Client-side recording:** `audio.record`.
- **Listener delay** per role.
- **Host health:**
  - Wake Lock keeps the host awake;
  - warnings when the tab may be throttled or the PC may sleep;
  - automatic decoder restart after USB faults;
  - a health line shown to clients (receiver up or down, last decode time).
- **Multiple receivers:** one host with several dongles or bridges. Each runs its own decoder, and clients choose a receiver if their role allows it.

<a id="headless-host-and-linux-server"></a>

## Headless receiver server

The [source prerelease](guide/HEADLESS_RECEIVER.md#choose-a-build) is strictly for testing purposes; functionality is not guaranteed. A Node launcher runs the Rust receiver, patched native dsd-neo, the HTTPS bridge and a sandboxed Chromium session for WebRTC. Use signed-in manual startup and manual hard-crash recovery on Windows, or the supplied Linux systemd unit. Even when the unit starts at boot, the trusted local operator starts `receive` or `replay` manually. LAN works without Internet; the optional hosted route requires explicit provisioning and direct UDP media. See the [setup guide](guide/HEADLESS_RECEIVER.md) for local commands, saved state and verification.

ARM64, container packaging, browser Owner administration and Windows startup before sign-in are outside this x64 preview. The host runs separately from the public web deployment. Previously qualified Windows and Linux archives remain private while redistribution is under review.

## Limits and risks

- A browser host's tab must stay open and awake. A headless receiver needs its local processes and network path to stay up.
- Capacity per browser host is an estimate to verify: around 10 clients. Each needs about 32 kb/s of audio plus live data upload, and a per-client audio mix. The headless receiver allows one admitted device at a time.
- **Relay bandwidth:** a self-hosted TURN relay uses the operator's VM and bandwidth; the preview limits relay credentials to explicitly approved receivers.
- Laws on monitoring and on sharing what was received, decrypted audio included, differ by country. The host owner is responsible for what they share.

## Milestones

Phase 7 (hardening) comes first. Remote access is developed on the `remote-access` branch. Each push to it deploys a
preview build, separate from the production site, and all live remote access tests run on that preview.

Phone and computer LAN pairing and the isolated live DMR QA checks for fixed-span control-plus-payload
decoding ([#34](https://github.com/ilazim/DSDWeb/issues/34)) and mutually scoped clear audio
([#53](https://github.com/ilazim/DSDWeb/issues/53)) passed before promotion. Overlapping calls on
distinct carriers and listener reconnect were verified separately with synthetic replay, not as
on-air overlap; live P25 in-span voice following remains unverified on air. This does not establish
direct connectivity from a public-IP host or across routed networks.

Phases 8, 9, 10 and 12 were built and tested in the web app on the preview site before promotion. A native Android debug prerelease is published. Phase 13 has a [testing source prerelease](guide/HEADLESS_RECEIVER.md#choose-a-build) for x64; broader deployment targets remain separate.

| Phase | Scope | Done when |
| --- | --- | --- |
| 8. Host and protocol | Identity keys, one-invite signaling through Supabase or the LAN bridge, WebRTC transport, live data and audio streams, host-side role filter | Two browsers on a LAN with no internet, and two over the internet with the host on a public IP: a client uses a single key, receives live data and audio from a real dongle, and cannot access denied streams or commands |
| 9. Membership and roles | Migrations with RLS and live two-user tests, invites (guest and limited), roles UI, control lock, audit log, revocation | A removed member is cut off immediately; each built-in role sees exactly its permissions |
| 10. Web client mode | Connect screen, role-aware console, history paging, bandwidth modes, alerts, shared names, client recording | A Listener in Firefox hears audio and sees live calls but no history and no controls |
| 11. Android client | Dedicated Android app | 0.5.0 debug prerelease published; see the [Android guide](guide/ANDROID.md) for acceptance scope |
| 12. Host extras | Multiple receivers, listener delay, host dashboard, host health and Wake Lock | Two dongles on one host, each chosen by a different client |
| 13. Headless receiver server | Testing source prerelease for Windows and Linux x64; local source commands and one-device LAN or dual-route invites | [Verified scope](guide/HEADLESS_RECEIVER.md#what-has-been-verified): Android LAN and a separate Linux direct off-site browser playback check using earlier private builds |
| Relay (preview) | Optional self-hosted TURN with temporary credentials for an approved receiver's host and invite devices (see [Relay](#relay-turn-on-a-dedicated-vm)) | A signed-out invite recipient connects through a selected relayed pair from an independent network; routed/off-site browser acceptance is pending ([#116](https://github.com/ilazim/DSDWeb/issues/116)) |
