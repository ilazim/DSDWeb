// SPDX-License-Identifier: GPL-3.0-or-later
import type { BridgeInput } from '@dsdweb/inputs';
import { useState } from 'react';

export function BridgeSourceFields({ url, token, setUrl, setToken, busy, input, frequency, setFrequency }: {
  url: string; token: string; setUrl(value: string): void; setToken(value: string): void;
  busy: boolean; input?: BridgeInput; frequency: string; setFrequency(value: string): void;
}) {
  const [error, setError] = useState('');
  return <>
    <label className="field">Bridge URL
      <input type="text" value={url} disabled={busy} onChange={event => setUrl(event.target.value)} />
    </label>
    <label className="field">Pairing token
      <input type="password" value={token} disabled={busy} autoComplete="off" spellCheck={false}
        onChange={event => setToken(event.target.value)} />
    </label>
    <label className="field">Bridge frequency (MHz)
      <input type="number" inputMode="decimal" min="0.1" max="1766" step="any" value={frequency}
        disabled={busy && !input?.tunable} onChange={event => setFrequency(event.target.value)} />
    </label>
    {input?.tunable && <button type="button" className="button" onClick={async () => {
      setError('');
      try { await input.setFrequency(Math.round(Number(frequency) * 1e6)); }
      catch (failure) { setError(String(failure)); }
    }}>Tune bridge</button>}
    {error && <p role="alert">{error}</p>}
    <p className="muted text-xs">Start the bridge and enter its console token. Allow Chrome’s local-network access prompt to connect to this computer. The starting frequency applies to rtl_tcp; for PCM, tune SDR++ first.</p>
  </>;
}
