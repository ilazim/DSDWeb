// SPDX-License-Identifier: GPL-3.0-or-later
import { builtinRoles, decodeReceiverInvite, inviteOptionsCommand, inviteRoutes, issueInviteCommand, issuedReceiverInvite,
  remoteInviteRoles, type InviteRoutes, type IssuedReceiverInvite } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { initialInviteFields, InviteFields } from './invite-fields';
import { QrCode } from './qr-code';
import { remoteConnection } from './remote-client';
import { parseJoinLink } from './remote-internet';
import { Outcome, Row, useRunner } from './ui';

export function RemoteInviteShare() {
  const connection = remoteConnection();
  const [routes, setRoutes] = useState<InviteRoutes>();
  const [role, setRole] = useState<(typeof remoteInviteRoles)[number]>('listener');
  const [label, setLabel] = useState('');
  const [uses, setUses] = useState(1);
  const [fields, setFields] = useState(initialInviteFields);
  const [invite, setInvite] = useState<IssuedReceiverInvite>();
  const action = useRunner();

  useEffect(() => {
    let mounted = true;
    setRoutes(undefined);
    setInvite(undefined);
    void connection?.request(inviteOptionsCommand).then((value) => {
      const parsed = inviteRoutes.safeParse(value);
      if (mounted && parsed.success) setRoutes(parsed.data);
    }, () => undefined);
    return () => { mounted = false; };
  }, [connection]);

  if (!routes || !connection) return null;
  return <details>
    <summary>Share an invite</summary>
    <p className="note">{routes.lan || routes.internet ? `The running receiver can issue invites for ${routes.lan && routes.internet ? 'LAN and internet'
      : routes.lan ? 'LAN' : 'internet'}.` : 'No routes were ready when this phone connected.'} The local owner manages and revokes invites in Share.</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      void action.run(async () => {
        const { hours, noExpiry, guest, guestMinutes, inviteName, hostComment } = fields;
        const result = issuedReceiverInvite.parse(await connection.request(issueInviteCommand, { role, label, uses,
          hours: noExpiry ? null : hours, inviteName, hostComment, ...(guest && { guestMinutes }) }));
        const signed = await decodeReceiverInvite(result.key);
        const url = new URL(result.link);
        if (url.protocol !== 'https:' || url.username || url.password || url.search
          || parseJoinLink(url.hash)?.receiver !== result.key || signed.host !== connection.hostKey || signed.role !== role) {
          throw new Error('Invalid invite from the receiver.');
        }
        if (remoteConnection() === connection) setInvite(result);
      }, 'Invite created.');
    }}>
      <Row label="Role"><select aria-label="Guest invite role" value={role} onChange={(event) => {
        const next = remoteInviteRoles.find((id) => id === event.target.value);
        if (next) setRole(next);
      }}>{remoteInviteRoles.map((id) => <option key={id} value={id}>{builtinRoles[id].name}</option>)}</select></Row>
      <Row label="Receiver name"><input aria-label="Invite receiver name" value={label} maxLength={64} onChange={(event) => setLabel(event.target.value)} /></Row>
      <Row label="Uses"><input type="number" aria-label="Guest invite uses" min={1} max={100} value={uses}
        onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} /></Row>
      <InviteFields fields={fields} onChange={setFields} />
      <button className="btn" type="submit" disabled={action.busy || !label.trim()}>Create receiver invite</button>
    </form>
    <Outcome message={action.message} error={action.error} />
    {invite && <div className="invite">
      <textarea className="code" aria-label="Issued invite key" rows={3} value={invite.key} readOnly />
      <div className="btns">
        <button className="btn" type="button" onClick={() => void navigator.clipboard?.writeText(invite.key)}>Copy invite key</button>
        <button className="btn" type="button" onClick={() => void navigator.clipboard?.writeText(invite.link)}>Copy link</button>
        {navigator.share && <button className="btn" type="button" onClick={() => void navigator.share({ url: invite.link }).catch(() => undefined)}>Share link</button>}
      </div>
      <QrCode text={invite.link} label="Issued invite QR code" />
    </div>}
  </details>;
}
