// SPDX-License-Identifier: GPL-3.0-or-later
import type { AuditRecord, HostService, MemberRecord } from '@dsdweb/remote';
import { Head } from './ui';

const types = [
  'connected', 'disconnected', 'request', 'denied', 'rejected', 'pair_rejected', 'member_added', 'member_updated', 'member_removed', 'role_changed',
  'role_saved', 'role_deleted', 'lock_acquired', 'lock_taken', 'lock_released', 'lock_expired', 'lock_requested', 'revoked', 'guest_expired', 'invite_expired', 'kicked',
  'member_banned', 'member_unbanned',
];
const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  URL.revokeObjectURL(url);
}

/** The host's audit log with a filter by event type or member, and CSV or JSON export of what the filter shows. The log keeps its cap of 2000 rows. */
export function AuditSection({ service, audit, members, typeFilter, memberFilter, onType, onMember }: {
  service: HostService; audit: AuditRecord[]; members: MemberRecord[];
  typeFilter: string; memberFilter: string; onType(type: string): void; onMember(clientKey: string): void;
}) {
  const filter = { ...(typeFilter ? { types: [typeFilter] } : {}), ...(memberFilter ? { clientKey: memberFilter } : {}) };
  return <section aria-label="Audit">
    <Head title="Audit log" id="audit-title">
      <button type="button" className="btn small" disabled={!audit.length} onClick={() => void service.audit.exportCsv(filter).then((text) => download('dsdweb-audit.csv', text, 'text/csv'))}>CSV</button>
      <button type="button" className="btn small" disabled={!audit.length} onClick={() => void service.audit.exportJson(filter).then((text) => download('dsdweb-audit.json', text, 'application/json'))}>JSON</button>
    </Head>
    <div className="btns">
      <select aria-label="Filter by event" value={typeFilter} onChange={(event) => onType(event.target.value)}>
        <option value="">All events</option>
        {types.map((type) => <option key={type} value={type}>{type.replaceAll('_', ' ')}</option>)}
      </select>
      <select aria-label="Filter by member" value={memberFilter} onChange={(event) => onMember(event.target.value)}>
        <option value="">All members</option>
        {members.map((member) => <option key={member.clientKey} value={member.clientKey}>{member.name}</option>)}
      </select>
    </div>
    {audit.length ? <table className="grid" aria-label="Audit log">
      <thead><tr><th>Time</th><th>Event</th><th>Device</th><th>Detail</th></tr></thead>
      <tbody>{audit.map((row) => <tr key={row.id}>
        <td className="muted">{new Date(row.at).toLocaleTimeString()}</td>
        <td className={['denied', 'rejected', 'pair_rejected', 'revoked'].includes(row.type) ? 'warn' : undefined}>{row.type.replaceAll('_', ' ')}</td>
        <td className="wrap">{row.name || (row.clientKey ? short(row.clientKey) : '—')}</td>
        <td className="wrap muted">{[row.command, row.reason, row.detail].filter(Boolean).join(' · ') || '—'}</td>
      </tr>)}</tbody>
    </table> : <p className="empty-row">No entries{typeFilter || memberFilter ? ' match' : ' yet'}.</p>}
  </section>;
}
