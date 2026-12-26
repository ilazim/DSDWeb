# Opt-in hosted receiver integration

The LAN host can use an existing hosted mailbox alongside its local HTTPS route. First start the receiver with LAN-only settings so it creates its private Chromium profile and `host-profile.json`. The existing device-host registration must have that same public key; the packaged host only checks the registration. It does not write a registration, create credentials, or change a registered key.

Add an optional `hosted` object to the private `host.json`:

| Setting | Value |
| --- | --- |
| `projectOrigin` | Exact HTTPS origin of the project already configured in the existing guest app. |
| `receiverId` | UUID of the existing device-host registration. |
| `hostKey` | Expected public key of that registration and the durable local profile. |
| `publishableKey` | Project `sb_publishable_…` key. |
| `ownerCredentialFile` | Path to the private regular file containing the owner credential, absolute or relative to `host.json`. Follow [the adapter's file permissions](hosted-mailbox.md). |
| `guestOrigin` | Optional exact HTTPS origin of the existing guest web app. Requires an explicit LAN bind. The bridge allows that origin only for guest offers. |
| `stunUrls` | Optional list of hosted `stun:` or `stuns:` URLs. Omit for the existing default, or use `[]` for host candidates only. LAN ICE remains separate. |

Keep the project, receiver ID, and Chromium profile together. A profile previously used for one project/receiver pair refuses migration to another pair. Remote lookup must match the expected receiver ID and host key before hosted polling or publication can proceed. Hosted lookup or service unavailability leaves the LAN route running. Polling is direct-only; the adapter does not request TURN credentials. Keep the hosted registration without backend TURN approval if unchanged guest clients must never be issued relay credentials.

Use the local CLI `routes <state>` to inspect LAN and hosted readiness separately. Existing `issue` and `issue-audio` are LAN-only. `issue-dual` and `issue-dual-audio` request one signed invite carrying both routes, and fail without exporting a key if either route is unavailable. A failed or interrupted hosted publication leaves durable revocation work, not a locally usable grant. Revocation removes local access before the remote revoke is attempted. Keep the matching hosted configuration and profile on restart to drain outstanding revokes. An already active dual grant must be revoked before starting without its hosted configuration.

Owner credentials remain in Node. The browser gets only public routing parameters and a bounded mailbox API on the dedicated loopback admin page. No production hosted backend or unattended hosted deployment has been qualified by these integration checks.

Offline coverage is in `hosted-integration.test.ts` (mocked mailbox and durable storage) and `hosted-browser.test.mjs` (a staged Windows package, mocked Node mailbox, genuine Chromium WebRTC, and synthetic DMR replay). The browser fixture's mock is substituted at test bundle time; the production launcher has no mock backend option.
