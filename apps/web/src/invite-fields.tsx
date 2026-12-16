// SPDX-License-Identifier: GPL-3.0-or-later
import { Row } from './ui';

export const initialInviteFields = { hours: 24, noExpiry: false, guest: false, guestMinutes: 60, inviteName: '', hostComment: '' };

export function InviteFields({ fields, onChange }: {
  fields: typeof initialInviteFields;
  onChange(fields: typeof initialInviteFields): void;
}) {
  const { hours, noExpiry, guest, guestMinutes, inviteName, hostComment } = fields;
  return <>
    <Row label="Invite name"><input type="text" aria-label="Invite name" value={inviteName} maxLength={64} placeholder="Optional · host only"
      onChange={(event) => onChange({ ...fields, inviteName: event.target.value })} /></Row>
    <Row label="Host comment"><textarea className="code" aria-label="Host comment" value={hostComment} maxLength={500} rows={2} placeholder="Optional · host only"
      onChange={(event) => onChange({ ...fields, hostComment: event.target.value })} /></Row>
    <Row label="Expiry"><select aria-label="Invite expiry" value={noExpiry ? 'never' : 'finite'}
      onChange={(event) => onChange({ ...fields, noExpiry: event.target.value === 'never' })}>
      <option value="finite">Expires after a set time</option><option value="never">No expiry</option>
    </select></Row>
    {!noExpiry && <Row label="Valid for (hours)"><input type="number" aria-label="Invite validity in hours" min={1} max={720} value={hours}
      onChange={(event) => onChange({ ...fields, hours: Math.max(1, Math.min(720, Number(event.target.value) || 1)) })} /></Row>}
    <Row label="Guest"><span><input type="checkbox" aria-label="Guest invite" checked={guest}
      onChange={(event) => onChange({ ...fields, guest: event.target.checked })} /> Limit each device’s time after joining</span></Row>
    {guest && <Row label="Guest minutes"><input type="number" aria-label="Guest minutes" min={1} max={43200} value={guestMinutes}
      onChange={(event) => onChange({ ...fields, guestMinutes: Math.max(1, Math.min(43200, Number(event.target.value) || 1)) })} /></Row>}
    <p className="note">{noExpiry ? 'This invite has no time limit. Use limits still apply, and revoking the invite ends access. A guest duration limits each device’s access after it joins.'
      : 'When the invite expires, its devices are disconnected and cannot reconnect. A shorter guest duration ends access sooner.'}</p>
  </>;
}
