# Share a DSDWeb receiver

Use **Share** on a desktop receiver and **Remote** on the invited device. Production provides separate modes for direct Internet sharing and offline LAN sharing. In either mode, the recipient needs one invitation and neither device needs a DSDWeb account.

## Prepare the host

1. Open [production DSDWeb](https://dsdweb.inteser.xyz/) in desktop Chrome or Edge. For offline use, open the local app from the bridge as described below.
2. Start decoding in **Monitor**. To verify playback before using live hardware, prepare a [clear voice replay](QUICK_START.md); because it is short, have it ready to start again after the recipient connects.
3. Open **Share** and turn on **Share this receiver**. Keep the browser tab open and the host computer awake. **Wake Lock** can help on supported browsers; the session still depends on the host remaining available. Use only radio traffic you are allowed to share.

## Direct Internet sharing

Use **Invite link or key** when both devices can reach the Internet. This also works on the same Wi-Fi when both devices can reach hosted signaling.

1. In **Share → Invite link or key**, enter a receiver name and select **Register this receiver** the first time. Use the same browser profile and site to manage the registration and invites.
2. When **Ready for invites** appears, choose the role, validity and use limit. **Listener** is a good starting point for live data and audio. Select **Create invite link**.
3. Send the link or QR code privately, or send the invite key for pasting into Remote. The receiver must remain online while the recipient joins and listens.

Production uses direct WebRTC with STUN and has no TURN relay. Hosted signaling helps the peers find one another; it does not carry radio audio. Across separate networks, plan for at least one publicly reachable peer. Restrictive firewalls, NAT or CGNAT can still prevent a direct media connection even when the invite is accepted. The hosted development preview's optional TURN support is limited to approved receivers; see [relay verification status](https://github.com/ilazim/DSDWeb/blob/main/docs/remote-access.md#relay-turn-on-a-dedicated-vm).

## Offline LAN sharing

Use **LAN without internet** when both devices can reach each other on the same local network. It requires the local HTTPS pairing bridge and a certificate both devices trust. No public IP, hosted sign-in or Internet connection is needed. Guest Wi-Fi that isolates clients can prevent this path from working.

1. Get the [`dsdweb-bridge` program](https://github.com/ilazim/DSDWeb/blob/main/bridge/README.md#one-step-lan-invites) and [build the web app](https://github.com/ilazim/DSDWeb/blob/main/apps/web/DEPLOY.md) before going offline. Run the bridge on the LAN with an HTTPS certificate and a listen address reachable from both devices. Point `-lan-app` at the built `apps/web/dist` and set `-origin` to the exact LAN HTTPS origin (for example, `https://receiver.example:8766`). Use a hostname or address that matches the certificate and works from both devices. Follow the bridge guide for its launch flags.
2. Open the bridge-served HTTPS app on the host and recipient's browser. On the host, start the decoder and turn on sharing. Under **Share → LAN without internet**, enter the **Bridge address** and the **Host token** printed by the bridge. Select **Connect LAN bridge**. Keep the host token private.
3. Once **LAN bridge ready** appears, choose a receiver name, role and invite limits, then **Create invite**. Send the link, QR code or invite key to the recipient.
4. Keep the bridge and receiver tab running. The bridge handles local connection setup; the media stream travels directly between devices. This setup does not depend on the separate **Network bridge** sample input in Monitor.

## Join and listen

The web Remote client needs WebRTC, WebCrypto, IndexedDB and Web Audio for playback. It doesn't need WebUSB or the local decoder's shared memory. The project has tested a local Firefox Listener fixture; broader physical-device and Safari/WebKit coverage remain open.

1. Open the invite link, scan its QR code, or paste the link or invite key into **Connect with an invite** in **Remote**. The web client starts pairing automatically. On production mobile web, **Live** is the default view. [Native Android Remote](ANDROID.md) has its own pairing steps.
2. If prompted, select **Enable audio**. Confirm that the host is decoding a clear voice call and that your role and **Listen** settings allow it. **Text only** omits audio; **Full** bandwidth is needed for available signal plots.
3. To reconnect, use the saved receiver in **Remote** from the same site and browser profile. **Disconnect** ends the current connection; **Forget** removes saved access in the client. The host can revoke access separately.

## Set and remove access

- **Listener** gets live data and audio. **Monitor** gets live data and plots without audio. **Feed** is for audio from a configured talkgroup list. **Operator** can have history, audio and receiver controls; keep **Owner** access for administration. Check the [permission reference](https://github.com/ilazim/DSDWeb/blob/main/docs/remote-access.md#permissions) before making a custom role.
- To narrow what you hear within your permissions, use **Talkgroups → Receive → Selected only** and **Apply receive preferences**. On mobile web, look in **Listen**. If controls are unavailable, check the role, the host's control lock and whether the host opted in to session changes.
- To block future use and cut off existing sessions using an invite, select **Revoke** in **Issued invites** (Internet) or **Open invites** (LAN). To revoke just one Internet recipient, use **Invite devices → Revoke**; on LAN, use **Members → Remove** for a specific device. Invite validity and invite use limits govern new claims; guest access can also have a membership time limit. Use host revocation when access must stop now.

Browser fixture checks cover account-free pairing and revocation. A preview test also verified same-subnet pairing with the real HTTPS bridge, audio, saved reconnect and revocation with no Internet uplink. These checks do not establish reliable off-site media through restrictive networks.

[Project sharing walkthrough](https://github.com/ilazim/DSDWeb/wiki/Sharing-a-Receiver) · [How remote access works](https://github.com/ilazim/DSDWeb/blob/main/docs/remote-access.md) · [Fix a connection or audio problem](TROUBLESHOOTING.md#an-invite-doesnt-connect)
