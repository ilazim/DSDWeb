# Share a DSDWeb receiver

Use **Share** on a desktop browser receiver and **Remote** on the invited device. One invite can include local-network and hosted Internet routes. Open its link, scan its QR, or paste its key to start connecting. Neither device needs a DSDWeb account.

On the [private headless receiver](HEADLESS_RECEIVER.md), the operator uses the local CLI to start reception or replay and manage one active view or clear-audio grant for one device. Listeners use the same Remote clients. See the headless setup for [offline LAN](HEADLESS_RECEIVER.md#set-up-lan-and-play-a-first-call) or [explicit hosted Internet provisioning](HEADLESS_RECEIVER.md#add-hosted-internet-signaling). The browser host's Share controls and mobile Owner issuance below do not apply to the headless CLI.

## Prepare the host

1. Open [production DSDWeb](https://dsdweb.inteser.xyz/) in desktop Chrome or Edge. For offline use, open the local app from the bridge as described below.
2. Start decoding in **Monitor**. To verify playback before using live hardware, prepare a [clear voice replay](QUICK_START.md); because it is short, have it ready to start again after the recipient connects.
3. Open **Share** and turn on **Share this receiver**. Keep the browser tab open and the host computer awake. **Wake Lock** can help on supported browsers; the session still depends on the host remaining available. Use only radio traffic you are allowed to share.

## Direct Internet sharing

Set up hosted signaling when both devices can reach the Internet. It can also work for guests on the same Wi-Fi. If both routes are available, the invite tries LAN first.

1. In **Share → Hosted signaling**, enter a receiver name and select **Register for internet sharing** the first time. Use the same browser profile and site to manage the registration and invites.
2. When **Internet route ready** appears, use **New receiver invite** to choose the role, receiver label, validity and use limit. **Listener** is a good starting point for live data and audio. Select **Create invite**.
3. Send the link or QR code privately, or send the invite key for pasting into Remote. The receiver must remain online while the recipient joins and listens.

Production uses direct WebRTC with STUN and has no TURN relay. Hosted signaling helps the peers find one another; it does not carry radio audio. Across separate networks, plan for at least one publicly reachable peer. Restrictive firewalls, NAT or CGNAT can still prevent a direct media connection even when the invite is accepted. The hosted development preview's optional TURN support is limited to approved receivers; see [relay verification status](https://github.com/ilazim/DSDWeb/blob/headless-builds/docs/remote-access.md#relay-turn-on-a-dedicated-vm).

## Offline LAN sharing

Use the local HTTPS pairing bridge when both devices can reach each other on the same local network. Both need to trust its certificate. No public IP, hosted sign-in or Internet connection is needed. Guest Wi-Fi that isolates clients can prevent this path from working.

1. Get the [`dsdweb-bridge` program](https://github.com/ilazim/DSDWeb/blob/main/bridge/README.md#one-step-lan-invites) and [build the web app](https://github.com/ilazim/DSDWeb/blob/main/apps/web/DEPLOY.md) before going offline. Run the bridge on the LAN with an HTTPS certificate and a listen address reachable from both devices. Point `-lan-app` at the built `apps/web/dist` and set `-origin` to the exact LAN HTTPS origin (for example, `https://receiver.example:8766`). Use a hostname or address that matches the certificate and works from both devices. Follow the bridge guide for its launch flags.
2. Open the bridge-served HTTPS app on the host and recipient's browser. On the host, start the decoder and turn on sharing. Under **Share → LAN pairing bridge**, enter the **Bridge address** and **Host token** printed by the bridge. Select **Connect LAN bridge**. Keep the host token private.
3. Once **LAN bridge ready** appears, choose a receiver name, role and invite limits, then **Create invite**. An offline recipient can open the bridge-served app and paste the same key, even when the invite also offers hosted signaling.
4. Keep the bridge and receiver tab running. The bridge handles local connection setup; the media stream travels directly between devices. This setup does not depend on the separate **Network bridge** sample input in Monitor.

## Join and listen

The web Remote client needs WebRTC, WebCrypto, IndexedDB and Web Audio for playback. It doesn't need WebUSB or the local decoder's shared memory. The project has tested a local Firefox Listener fixture; broader physical-device and Safari/WebKit coverage remain open.

1. Open the invite link, scan its QR code, or paste the link or invite key into **Connect with an invite** in **Remote**. The web client starts pairing automatically. On production mobile web, **Live** is the default view. [Native Android Remote](ANDROID.md) has its own pairing steps.
2. If prompted, select **Enable audio**. Confirm that the host is decoding a clear voice call and that your role and **Listen** settings allow it. **Text only** omits audio; **Full** bandwidth is needed for available signal plots.
3. To reconnect, use the saved receiver in **Remote** from the same site and browser profile. **Disconnect** ends the current connection; **Forget** removes saved access in the client. The host can revoke access separately.

## Set and remove access

These roles and controls apply to a browser host.

- **Listener** gets live data and audio. **Monitor** gets live data and plots without audio. **Feed** is for audio from a configured talkgroup list. **Operator** can have history, audio and receiver controls; keep **Owner** access for administration. Check the [permission reference](https://github.com/ilazim/DSDWeb/blob/headless-builds/docs/remote-access.md#permissions) before making a custom role.
- To narrow what you hear within your permissions, use **Talkgroups → Receive → Selected only** and **Apply receive preferences**. On mobile web, look in **Listen**. If controls are unavailable, check the role, the host's control lock and whether the host opted in to session changes.
- A phone that was explicitly admitted as **Owner** can request a non-Owner guest invite from the running receiver. Use **Share an invite** in the mobile web **Listen** tab or the Android app's **Share receiver invite** action. Operators and Listeners cannot issue invites.
- To block future use and cut off existing sessions using a unified invite, select **Revoke** in **Open invites**. Older hosted invites are under **Manage older internet and account access**. Use **Members** to remove a particular unified member. Invite validity and use limits govern new claims; guest access can also have a membership time limit.

Browser fixture checks cover account-free pairing and revocation. A preview test also verified same-subnet pairing with the real HTTPS bridge, audio, saved reconnect and revocation with no Internet uplink. These checks do not establish reliable off-site media through restrictive networks.

[Project sharing walkthrough](https://github.com/ilazim/DSDWeb/wiki/Sharing-a-Receiver) · [How remote access works](https://github.com/ilazim/DSDWeb/blob/headless-builds/docs/remote-access.md) · [Fix a connection or audio problem](TROUBLESHOOTING.md#an-invite-doesnt-connect)
