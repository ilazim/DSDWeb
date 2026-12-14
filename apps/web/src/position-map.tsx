// SPDX-License-Identifier: GPL-3.0-or-later
import { useId, useState } from 'react';
import { positionKey, useReceiver } from './receiver-store';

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
  return <section className="panel" aria-labelledby="map-title">
    <div className="section-index">10 / POSITIONS</div>
    <h2 id="map-title">Radio positions</h2>
    <p className="muted mt-1 text-sm">{reports.length ? `${reports.length} latest radio reports` : 'Waiting for position reports'} · {tile ? 'External world tile' : 'Offline grid'}</p>
    <svg viewBox={`0 0 ${width} ${bottom + 12}`} className="position-grid mt-3" role="img" aria-label="Radio position map">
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
    {reports.length > 0 && <ul className="event-list mt-3" aria-label="Position reports">{reports.map((report) => <li key={positionKey(report)}>
      {label(report)} · {report.lat.toFixed(5)}, {report.lon.toFixed(5)}{report.flags & 128 ? ' · Fix may be old' : ''}
    </li>)}</ul>}
    <details className="mt-3 text-sm"><summary>Optional basemap</summary>
      <form className="grid gap-2 mt-2" onSubmit={(event) => {
        event.preventDefault();
        try {
          const url = new URL(template.trim().replace(/\{[zxy]\}/g, '0'));
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
          setTile(url.href);
          setError('');
        } catch { setError('Enter an HTTPS tile URL supporting CORS.'); }
      }}>
        <label className="field">Tile URL template
          <input className="number-setting" placeholder="https://host/{z}/{x}/{y}.png" value={template} onChange={(event) => setTemplate(event.target.value)} />
        </label>
        <p className="muted text-xs">Loads only the world tile (0/0/0). Radio positions stay in the browser.</p>
        <div className="flex gap-2"><button className="button" type="submit">Load tile</button>
          <button className="button" type="button" disabled={!tile} onClick={() => setTile('')}>Use offline grid</button></div>
        {error && <p role="alert">{error}</p>}
      </form>
    </details>
  </section>;
}
