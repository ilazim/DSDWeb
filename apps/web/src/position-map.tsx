// SPDX-License-Identifier: GPL-3.0-or-later
import { useId, useState } from 'react';
import { positionKey, useReceiver } from './receiver-store';
import { Head, Row } from './ui';

const width = 600;
const left = 42;
const right = width - 16;
const top = 26;
const bottom = 280;
const mercator = (lat: number) => Math.asinh(Math.tan(lat * Math.PI / 180));
const latitudeLimit = mercator(75);
const tileHeight = (bottom - top) * Math.PI / latitudeLimit;
const x = (lon: number) => left + (lon + 180) * (right - left) / 360;
const y = (lat: number) => top + (1 - mercator(Math.max(-75, Math.min(75, lat))) / latitudeLimit) * (bottom - top) / 2;

export function PositionMap() {
  const reports = useReceiver((state) => state.positions);
  const plotId = useId();
  const [template, setTemplate] = useState('');
  const [tile, setTile] = useState('');
  const [error, setError] = useState('');
  const label = (position: typeof reports[number]) => position.label || position.source_text || (position.source_id ? `Radio ${position.source_id}` : 'Unknown radio');
  return <div className="page"><div className="page-grid">
    <section aria-labelledby="map-title">
      <Head title="Radio positions" id="map-title">{reports.length ? `${reports.length} latest radio reports` : 'Waiting for reports'} · {tile ? 'world tile' : 'offline grid'}</Head>
      <svg viewBox={`0 0 ${width} ${bottom + 12}`} className="position-grid" role="img" aria-label="Radio position map">
        <defs><clipPath id={plotId}><rect x={left} y={top} width={right - left} height={bottom - top} /></clipPath></defs>
        {tile && <g clipPath={`url(#${plotId})`}>
          <image href={tile} x={left} y={(top + bottom - tileHeight) / 2} width={right - left} height={tileHeight}
            preserveAspectRatio="none" crossOrigin="anonymous" onError={() => {
              setTile('');
              setError('The tile could not be loaded. The offline grid is active.');
            }} />
        </g>}
        <path d={`M${left} ${top}V${bottom}M${right} ${top}V${bottom}`} />
        {[-120, -60, 0, 60, 120].map((lon) => <g key={lon}>
          <path d={`M${x(lon)} ${top}V${bottom}`} /><text x={x(lon)} y={top - 8} textAnchor="middle">{lon}°</text>
        </g>)}
        {[-75, -60, -30, 0, 30, 60, 75].map((lat) => <g key={lat}>
          <path d={`M${left} ${y(lat)}H${right}`} /><text x={left - 7} y={y(lat)} textAnchor="end" dominantBaseline="central">{lat}°</text>
        </g>)}
        {reports.map((report) => <circle key={positionKey(report)} cx={x(report.lon)} cy={y(report.lat)} r="7">
          <title>{label(report)}: {report.lat.toFixed(5)}, {report.lon.toFixed(5)}</title>
        </circle>)}
      </svg>
    </section>
    <section aria-labelledby="reports-title">
      <Head title="Reports" id="reports-title" />
      {reports.length > 0 ? <ul className="lines" aria-label="Position reports">{reports.map((report) => <li key={positionKey(report)}>
        {label(report)} · {report.lat.toFixed(5)}, {report.lon.toFixed(5)}{report.flags & 128 ? ' · Fix may be old' : ''}
      </li>)}</ul> : <p className="empty-row">No position reports yet.</p>}
      <Head title="Basemap" />
      <form onSubmit={(event) => {
        event.preventDefault();
        try {
          const url = new URL(template.trim().replace(/\{[zxy]\}/g, '0'));
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
          setTile(url.href);
          setError('');
        } catch { setError('Enter an HTTPS tile URL supporting CORS.'); }
      }}>
        <Row label="Tile URL">
          <input type="text" aria-label="Tile URL template" placeholder="https://host/{z}/{x}/{y}.png" value={template} onChange={(event) => setTemplate(event.target.value)} />
        </Row>
        <div className="btns">
          <button className="btn" type="submit">Load tile</button>
          <button className="btn" type="button" disabled={!tile} onClick={() => setTile('')}>Offline grid</button>
        </div>
        {error && <p role="alert" className="alert">{error}</p>}
      </form>
    </section>
  </div></div>;
}
