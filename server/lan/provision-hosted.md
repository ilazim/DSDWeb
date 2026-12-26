# Provision a hosted receiver

`provision-hosted.mjs` is a separate operator command. It registers an initialized headless identity or returns the matching existing registration. The receiver does not run it at startup.

1. Start the packaged receiver once with its LAN-only `host.json` so it initializes `state/host-profile.json` and `state/chromium-profile/`. Stop it normally before provisioning. Use the same service account and leave the receiver stopped until the command exits.
2. Supply an existing, private 43-character owner credential file using the [mailbox file permissions](hosted-mailbox.md). For a fresh registration, supply a new owner credential generated independently with a secure random source (32 bytes, base64url without padding). Keep it in its original private file; the command never generates, replaces, or prints credentials. Use a private directory outside the served web root and package. On Windows, keep the private state, config and credential files accessible only to the service user, Administrators and SYSTEM.
3. Write a private `provision.json` beside your private `host.json`. The following uses placeholders; the credential path is relative to this provisioning file. `projectOrigin` must be the exact HTTPS origin already configured in the published guest app. Keep the receiver unapproved for TURN if relay must be unavailable to unchanged clients.

   ```json
   {
     "projectOrigin": "https://your-project.supabase.co",
     "publishableKey": "sb_publishable_REPLACE_ME",
     "ownerCredentialFile": "owner.txt",
     "receiverName": "My headless receiver"
   }
   ```

4. Run `node provision-hosted.mjs /private/host.json /private/provision.json` from the package using Node 24. On success, stdout contains one JSON object with **only** `receiverId` and `hostKey`. Add those to your `host.json`'s `hosted` object alongside `projectOrigin`, `publishableKey` and `ownerCredentialFile` (relative to `host.json`). The provisioner never edits either file and does not issue an invite.

If the response to registration is lost, the command checks the same credential/key pair again and never repeats the write in that run. If it reports an unconfirmed registration, retry with the exact same files and display name once connectivity is restored. An already-configured `host.json` can verify its registration but cannot register a replacement. A mismatch in the name, expected ID or public key is an error. Losing the headless profile or its original host key is not recoverable by reusing an old owner credential with another identity.

## Packaging

Include a separate Node ESM entry for `server/lan/provision-hosted.ts` in the package root as `provision-hosted.mjs`, next to the existing launcher and `web/` directory. Use the same esbuild dependency resolution as `host-runner.mjs`. Use an ESM `createRequire(import.meta.url)` banner if a bundled dependency requires CommonJS imports. Copy this guide and `hosted-mailbox.md` into the package outside `web/`, before writing `SHA256SUMS`. Do not package a populated configuration or credential file.
