# Remote access and client apps

This describes browser receiver sharing and the roadmap for dedicated client apps and a headless host.

## Goal

A DSDWeb instance with a radio (the **host**) can be shared with invited **clients**. Depending on their role, clients see live data, hear audio, browse history or control the receiver. Radio data, audio and history go **directly between host and client** over an encrypted peer-to-peer connection. If it can't find a direct route, the connection can fail; TURN relay support is deferred. The DSDWeb site serves the app, and Supabase or the local HTTPS bridge helps the two browsers connect.

Client apps never decode:
- an Android app, first built with Capacitor and later rewritten natively in Kotlin;
- a client mode in the web app.

## How it works

1. **Host.** The full web app runs in desktop Chrome or Edge with an RTL-SDR or a network bridge. "Share this receiver" creates a server entry with a name, invite links and a **host identity key**. The key is generated in the browser, can't be exported, and stays in IndexedDB.
   - Later: a headless host (Phase 13).
2. **Finding each other (signaling).** Host and client exchange connection offers through a replaceable signaling adapter (new package `@dsdweb/remote`):
   - **Internet mode:** the owner registers the receiver in their browser and issues a key, link or QR. Both devices use a private Supabase mailbox without signing in. Existing account members can still use their private Realtime channels with a signed-in legacy host.
   - **LAN mode:** no accounts and no internet. The [local HTTPS bridge](../bridge/README.md#one-step-lan-invites) exchanges connection details. A client starts the connection by scanning or pasting the owner's invite.
   - Signaling carries no radio data.
3. **Connection.** WebRTC, with DTLS/SRTP encryption.
   - Public STUN finds routes through home routers.
    - On the same LAN, the HTTPS bridge can pair devices without internet. Local network isolation can prevent a direct connection.
4. **Trust, without trusting our servers.**
   - The host signs its connection fingerprint with its identity key. Clients pin that key from the invite, which shows a short code and a QR code. A tampered signaling server can't impersonate the host.
   - Each client device gets its own key when it joins and signs a challenge bound to the connection.
   - Account tokens are never sent to a host.
5. **Enforcement on the host.** Every message is filtered by the client's role before it leaves the host, and every command is checked against the role's permissions. The client UI hides what a user can't do, but the host decides.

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

Permissions are enforced by the host. Roles are sets of these:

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

- Neither **internet** nor **LAN** requires an account. A hosted receiver's owner credential stays in the browser that registered it; LAN stores the roles and device keys locally and can use the HTTPS bridge without internet.
- Internet mode stores public receiver identity, roles, invite hashes and recipient credential hashes in Postgres. Only the matching host credential can manage a device-owned listing or take offers. The recipient gets only their own connection details. See [Supabase setup](../supabase/README.md#remote-access-internet-mode).
- **Invites:** links and QR codes, with an expiry, a use limit and a guest flag. A guest invite grants a time-limited membership that ends by itself.
- **Online status:** the hosted mailbox records receiver presence while the host polls; the browser shows live client connections for both transports. Legacy account connections use private Realtime presence.
- **Removal:** removing a member closes their connection at once and blocks reconnects.
- **Audit log:** control actions, connections and permission denials. It stays on the host and can be exported.

## Relay (TURN on a dedicated VM)

**Deferred.** The production and preview builds use direct WebRTC with STUN. Routed networks that
require a relay remain a known limitation ([#116](https://github.com/ilazim/DSDWeb/issues/116)).

- A coturn server on a Linux VM, separate from the web hosting. The relay forwards only encrypted WebRTC traffic and can't read it.
- **Access is limited to an allow-list of accounts while the relay is tested.** Short-lived TURN credentials are issued only to those accounts. Everyone else gets direct and LAN connections only.
- The credential service signs TURN usernames with a shared secret (the TURN REST API scheme). It runs on the same VM, so the web hosting stays static.
- **Hardening:**
  - TLS on 443 (TURNS) and UDP 3478;
  - relay ports limited to a fixed range;
  - private and loopback addresses denied;
  - per-user quotas and bandwidth caps;
  - fail2ban;
  - automatic security updates;
  - firewall: only the TURN ports plus SSH by key.
- **Monitoring:** active sessions and bandwidth, with no payload logging.
- **Setup:** the main agent sets the VM up with the access the maintainer provides, using scripts kept in the repo (`relay/`) so it can be rebuilt. Addresses and secrets stay out of the repo.

### Relay VM requirements

| Item | Requirement |
| --- | --- |
| OS | Debian 12 (bookworm) cloud image or netinstall, minimal, no desktop |
| CPU / RAM / disk | 2 vCPU (type `host`), 2 GB RAM, 20 GB disk (VirtIO SCSI, thin provisioned) |
| Network | One VirtIO NIC. Best is a public IPv4 directly on the VM (bridged or routed). Behind NAT, forward the ports below to it and give the VM a fixed private address |
| Ports in | UDP and TCP 3478 (TURN), TCP 443 (TURNS over TLS), TCP 80 (only for certificate renewal), UDP 49160–49359 (relay range, 200 ports), TCP 22 (SSH, ideally limited to the owner's address or a VPN) |
| IPv6 | Optional; if available, a routed /64 or one static address |
| DNS | A subdomain (e.g. `relay.<your-domain>`) pointing at the public IPv4, for a Let's Encrypt certificate |
| Access | A sudo user with SSH key login only (password login off), QEMU guest agent enabled |
| Hypervisor | Firewall on the VM allowing only the ports above, a snapshot before setup, and a backup schedule |
| Bandwidth | Low while access is restricted (about 50–150 kb/s per relayed client); set a monthly cap with the provider or uplink if possible |

## Clients

- **Web client.** Client mode runs in any modern browser, because it needs no WebUSB or SharedArrayBuffer. So Firefox, Safari and iPhone browsers work as clients.
- **Android app, Capacitor first.** Built from the same React client code. Sideload only (signed APK from the project's releases, no Play Store). Minimum Android 8 (API 26).
  - **Background audio** through a foreground service.
  - **Persistent notification** while connected in the background. It shows live activity (current talkgroup or alias, the system, the last event time) and has buttons for mute, next talkgroup and disconnect. It can be turned off in the app's settings, in which case the app still keeps the minimal notification Android requires for background audio.
  - **Alerts** and **automatic reconnect**.
  - **LAN pairing** by scanning a QR code.
  - **No third-party push notifications.**
- **Android app, native Kotlin later.** Same protocol and features, written natively for battery life, Android Auto and widgets, with media-session controls. The Capacitor app stays until the native one matches it.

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

## Headless host and Linux server

- **Headless host:** a host with no UI that only feeds clients. It runs native dsd-neo and the receivers, and speaks the same remote protocol and roles.
- **Linux server instance:** a packaged service for Linux (x86-64 and arm64, e.g. Raspberry Pi), set up with a systemd unit and a container image.
  - Built on the Go bridge plus native dsd-neo, with WebRTC from Pion.
  - Configured from a small admin page reached through the web client as Owner, or from a config file.
  - Starts at boot, reconnects to USB, rotates logs.
  - Supports LAN mode with no internet as well as internet mode.
- **Windows:** the same service later.

## Limits and risks

- A browser host's tab must stay open and awake. The headless host removes this limit.
- Capacity per browser host is an estimate to verify: around 10 clients. Each needs about 32 kb/s of audio plus live data upload, and a per-client audio mix. A headless host should scale further.
- **Relay costs** bandwidth on the VM, which is why it's limited to the owner while it's tested.
- Laws on monitoring and on sharing what was received, decrypted audio included, differ by country. The host owner is responsible for what they share.

## Milestones

Phase 7 (hardening) comes first. Remote access is developed on the `remote-access` branch. Each push to it deploys a
preview build, separate from the production site, and all live remote access tests run on that preview.

Phone and computer LAN pairing and the isolated live DMR checks for simultaneous span lanes and
per-listener audio ([#34](https://github.com/ilazim/DSDWeb/issues/34), [#53](https://github.com/ilazim/DSDWeb/issues/53))
passed before promotion. This does not establish direct connectivity from a public-IP host or across routed networks.

**Basic functionality** is everything in this plan except the relay. It is built and tested in the web app on the
preview site first: Phases 8, 9, 10 and 12. The Android app (Phase 11) starts once that works. The headless host
(Phase 13) and the native Android app (Phase 14) follow.

| Phase | Scope | Done when |
| --- | --- | --- |
| 8. Host and protocol | Identity keys, one-invite signaling through Supabase or the LAN bridge, WebRTC transport, live data and audio streams, host-side role filter | Two browsers on a LAN with no internet, and two over the internet with the host on a public IP: a client uses a single key, receives live data and audio from a real dongle, and cannot access denied streams or commands |
| 9. Membership and roles | Migrations with RLS and live two-user tests, invites (guest and limited), roles UI, control lock, audit log, revocation | A removed member is cut off immediately; each built-in role sees exactly its permissions |
| 10. Web client mode | Connect screen, role-aware console, history paging, bandwidth modes, alerts, shared names, client recording | A Listener in Firefox hears audio and sees live calls but no history and no controls |
| 11. Android app (Capacitor) | Background audio, persistent activity notification (toggle), notification controls, alerts, reconnect, LAN QR pairing, signed APK packaging (sideload) | The app stays connected with the screen off for 30 minutes, and the notification follows the active call |
| 12. Host extras | Multiple receivers, listener delay, host dashboard, host health and Wake Lock | Two dongles on one host, each chosen by a different client |
| 13. Headless host and Linux server | Native dsd-neo plus Go bridge plus Pion service, systemd and container packaging, admin page, LAN and internet modes | A Raspberry Pi feeds a phone over the LAN with no internet, and over the internet |
| 14. Native Android (Kotlin) | Native rewrite with the same protocol: media session, widgets, Android Auto | Matches the Capacitor app's tests; the Capacitor app is retired |
| Relay, deferred | TURN VM with credentials for allow-listed accounts (see [Relay](#relay-turn-on-a-dedicated-vm)) | An allow-listed account connects through the relay from a mobile network |
