// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiEventRow } from '@dsdweb/shared';
import { useRef, useState, type ReactNode } from 'react';

export function Head({ title, id, children }: { title: string; id?: string; children?: ReactNode }) {
  return <div className="head"><h2 id={id}>{title}</h2>{children && <span className="aside">{children}</span>}</div>;
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return <label className="kv"><span className="k">{label}</span>{children}</label>;
}

export function Readout({ label, items }: { label?: string; items: [string, ReactNode][] }) {
  return <dl className="kvs" aria-label={label}>
    {items.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
  </dl>;
}

export function downloadJson(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export const mhz = (hz?: number | null, digits = 6) => hz ? (hz / 1e6).toFixed(digits) : '—';

export function eventSource(row: Partial<Pick<ApiEventRow, 'source_id' | 'src_str' | 'src_label' | 'alias'>>) {
  const source = row.src_str || (row.source_id ? `Source ${row.source_id}` : '');
  const name = row.src_label || row.alias;
  return name && name !== source ? [source, name].filter(Boolean).join(' · ') : source;
}

/** Runs one list or decoder action at a time and reports its outcome. */
export function useRunner() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const working = useRef(false);
  async function run(action: () => Promise<void>, success: string) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try { await action(); setMessage(success); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { working.current = false; setBusy(false); }
  }
  return { busy, message, error, setError, run };
}

export function Outcome({ message, error }: { message: string; error: string }) {
  return <>
    {message && <p className="note" aria-live="polite">{message}</p>}
    {error && <p className="alert" role="alert">{error}</p>}
  </>;
}
