// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { defaultReceiverId } from '@dsdweb/remote';
import { eventKey, useReceiver } from './receiver-store';
import { useRadioNames } from './radio-names';
import { eventSource, Head } from './ui';

const categories = ['Other', 'Status', 'Voice', 'Data', 'Control', 'System'];

export function ActivityPanel() {
  const events = useReceiver((state) => state.events);
  const names = useRadioNames((state) => state.receivers.get(defaultReceiverId));
  const log = useReceiver((state) => state.log);
  const [filter, setFilter] = useState('all');
  const decoder = filter === 'decoder';
  const visible = events.filter((row) => {
    if (filter === 'text') return Boolean(row.text?.trim());
    if (filter === 'alias') return Boolean(row.alias?.trim());
    if (filter === 'gps') return Boolean(row.gps?.trim() || row.pos);
    return filter === 'all' || Number(filter) === row.category;
  });
  return (
    <section className="log" aria-labelledby="activity-title">
      <Head title="Event log" id="activity-title">
        <span className="muted">{decoder ? `${log.length} lines` : `${visible.length} / ${events.length}`}</span>
        <select aria-label="Event filter" className="filter-input w-auto" value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="all">All events</option>
          <option value="text">Text messages</option>
          <option value="alias">Talker aliases</option>
          <option value="gps">GPS events</option>
          {categories.map((label, index) => <option key={label} value={index}>{label}</option>)}
          <option value="decoder">Decoder log (control data)</option>
        </select>
      </Head>
      {decoder ? (log.length === 0 ? <p className="empty-row">Decoder output will appear here.</p>
        : <pre className="decoder-log" aria-label="Decoder log" tabIndex={0}>{log.slice().reverse().join('\n')}</pre>
      ) : visible.length === 0 ? (events.length === 0 && log.length > 0
        ? <p className="empty-row">No call events yet · {log.length} control messages in Decoder log{' '}
          <button type="button" className="btn small" onClick={() => setFilter('decoder')}>Show decoder log</button></p>
        : <p className="empty-row">{events.length ? 'No events match this filter.' : 'Decoded events will appear here.'}</p>) : (
        <table className="grid" aria-label="Event history">
          <thead><tr><th>Time</th><th>Type</th><th>System</th><th>Event</th><th>Detail</th></tr></thead>
          <tbody>
            {visible.map((row) => (
              <tr key={eventKey(row)}>
                <td className="muted"><time dateTime={row.event_time ? new Date(row.event_time * 1000).toISOString() : undefined}>
                  {row.event_time ? new Date(row.event_time * 1000).toLocaleTimeString() : '—'}
                </time></td>
                <td className={row.category === 2 ? 'ok' : row.category === 3 ? 'warn' : undefined}>{categories[row.category] ?? 'Other'}</td>
                <td>{row.sysid_string || '—'}</td>
                <td className="wrap">{row.event || row.internal || 'Decoder event'}</td>
                <td className="wrap muted">{[
                  eventSource({ ...row, src_label: row.radio_scope ? names?.get(row.radio_scope)?.lookup(row.source_id) : undefined }),
                  row.tgt_str || (row.target_id ? `Target ${row.target_id}` : ''), row.text, row.gps,
                ].filter(Boolean).join(' · ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
