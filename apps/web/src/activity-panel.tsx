// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { eventKey, useReceiver } from './receiver-store';

const categories = ['Other', 'Status', 'Voice', 'Data', 'Control', 'System'];

export function ActivityPanel() {
  const events = useReceiver((state) => state.events);
  const [filter, setFilter] = useState('all');
  const visible = events.filter((row) => {
    if (filter === 'text') return Boolean(row.text?.trim());
    if (filter === 'alias') return Boolean(row.alias?.trim());
    if (filter === 'gps') return Boolean(row.gps?.trim() || row.pos);
    return filter === 'all' || Number(filter) === row.category;
  });
  return (
    <section className="panel" aria-labelledby="activity-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="section-index">04 / HISTORY</div>
          <h2 id="activity-title">Activity</h2>
        </div>
        <label className="field">Event filter
          <select value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="all">All events</option>
            <option value="text">Text messages</option>
            <option value="alias">Talker aliases</option>
            <option value="gps">GPS events</option>
            {categories.map((label, index) => <option key={label} value={index}>{label}</option>)}
          </select>
        </label>
      </div>
      <p className="muted my-3 text-sm">{visible.length} of {events.length} events</p>
      {visible.length === 0 ? <p className="empty">{events.length ? 'No events match this filter.' : 'Decoded events will appear here.'}</p> : (
        <ol className="event-list" aria-label="Event history">
          {visible.map((row) => (
            <li key={eventKey(row)}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="pill">{categories[row.category] ?? 'Other'}</span>
                <span className="micro">{row.sysid_string || '—'}</span>
                <time className="muted" dateTime={row.event_time ? new Date(row.event_time * 1000).toISOString() : undefined}>
                  {row.event_time ? new Date(row.event_time * 1000).toLocaleTimeString() : '—'}
                </time>
              </div>
              <p className="mt-2 wrap-anywhere">{row.event || row.internal || 'Decoder event'}</p>
              <p className="muted mt-1 text-xs wrap-anywhere">{[
                row.src_str || (row.source_id ? `Source ${row.source_id}` : ''),
                row.tgt_str || (row.target_id ? `Target ${row.target_id}` : ''), row.alias, row.text, row.gps,
              ].filter(Boolean).join(' · ')}</p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
