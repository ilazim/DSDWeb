# Node hosted mailbox adapter

`openHostedMailbox(config, hostKey)` is opt-in. It opens no network connection until an operation is called. Pass the public key from the checked durable host profile, and call `ready()` before enabling the hosted route.

| Setting | Value |
| --- | --- |
| `projectOrigin` | Exact trusted HTTPS origin, without path, trailing slash, query, fragment or credentials. It must be the project already configured in the published client. |
| `receiverId` | Canonical lowercase UUID of the existing device-host registration in that project. |
| `publishableKey` | The project's `sb_publishable_…` key. This adapter does not accept secret keys or legacy JWTs. |
| `ownerCredentialFile` | Absolute path to the existing registration's 43-character owner credential; one final LF or CRLF is allowed. |

Provision the file and its parent directory outside the app, package, and any directory writable by untrusted users. On Linux, the service user must own the regular file, with no group or other mode bits (`0600` or `0400`). On Windows, place it on a local drive and allow only the service identity, SYSTEM and Administrators via the file ACL. The adapter checks the ACL using the system Windows PowerShell, without a visible window. Symlinks and multiply linked credential files are rejected. Nothing creates, rotates or registers a credential. The matching registration requires the **same host key** as well as the credential.

## Lifecycle and browser boundary

- `ready()` returns `false` when lookup doesn't match the pinned binding. An authorization failure invalidates a previously verified binding. Errors have a fixed `HostedMailboxError.code` and message; serialize only those fields across any future local binding. Missing configuration, a failed lookup or a hosted outage must not disable LAN.
- The host owns the browser boundary and durable invite state. Expose only `publish`, `revoke`, `takeOffers`, `active`, `answered` and `finish` to the pinned top-level admin page after validating the caller. Keep `ready` and all config in Node; only the public receiver UUID/readiness need to be conveyed. Do not pass an `AbortSignal` from Chromium. Supply a Node-side stop signal; every RPC sequence is also bounded to four seconds. The optional third argument to `openHostedMailbox` is a trusted fetch implementation for local testing, not an input from the browser.
- `takeOffers(signal?, limit?)` returns zero to eight projected offers and denies relay offers using a null answer. `active`, `finish` and `answered` only act on a matching direct attempt returned by this adapter. `answered` is the final local confirmation; call it once when attaching the peer. A poll lost after the server claims its rows cannot be replayed. The guest must open a fresh attempt.
- Retry an uncertain `publish` using the same digest and expiry, or queue a local revoke. `revoke` is safe to repeat. The adapter does not retry writes, persist a journal, or treat an unavailable RPC as proof that no write happened; durable publish/rollback/revoke belongs to the host.
- No TURN method is exposed. Keep the hosted receiver without backend TURN approval if unchanged relay-enabled guests must never receive guest relay credentials. The caller still needs its route-specific ICE configuration and direct-peer policy; this module does not create or inspect WebRTC connections.

`hosted-mailbox.test.ts` exercises the real Sync SDK against a synthetic `fetch`. Bundle it as a Node entry with the same pinned esbuild used in `server/lan/package.mjs`, then run `node --test` on that bundle. Tests never use a network backend and use `DSDWEB_TEST_TMP` (or the OS temporary directory) for their credential fixtures.
