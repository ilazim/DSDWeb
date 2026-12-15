// SPDX-License-Identifier: GPL-3.0-or-later
import type { BridgeInput } from '@dsdweb/inputs';
import { useState } from 'react';
import { updateRadioSettings, useRadioSettings } from './radio-settings';
import { Row } from './ui';

export function BridgeSourceFields({ url, token, setUrl, setToken, busy, input, frequency, setFrequency }: {
  url: string; token: string; setUrl(value: string): void; setToken(value: string): void;
  busy: boolean; input?: BridgeInput; frequency: string; setFrequency(value: string): void;
}) {
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const { autoPpm } = useRadioSettings();
  const liveRtl = input?.options.mode === 'rtl-tcp';
  const fixed = busy && !liveRtl;

  async function toggleAuto() {
    const next = !autoPpm;
    setError('');
    if (!liveRtl || !input) { updateRadioSettings({ autoPpm: next }); return; }
    setApplying(true);
    try {
      await input.setAutoPpm(next);
      updateRadioSettings({ autoPpm: next });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setApplying(false); }
  }

  return <>
    <Row label="Bridge URL">
      <input type="text" aria-label="Bridge URL" value={url} disabled={busy} onChange={event => setUrl(event.target.value)} />
    </Row>
    <Row label="Token">
      <input type="password" aria-label="Pairing token" value={token} disabled={busy} autoComplete="off" spellCheck={false}
        onChange={event => setToken(event.target.value)} />
    </Row>
    <Row label="Freq (MHz)">
      <input type="number" aria-label="Bridge frequency (MHz)" inputMode="decimal" min="0.1" max="1766" step="any" value={frequency}
        disabled={busy && !input?.tunable} onChange={event => setFrequency(event.target.value)} />
    </Row>
    <Row label="PPM">
      <button type="button" className="tag" aria-label="Automatic correction" aria-pressed={autoPpm} disabled={fixed || applying}
        onClick={() => void toggleAuto()}>AUTO</button>
      {fixed && <span className="muted"> Applies at the next start</span>}
    </Row>
    {input?.tunable && <div className="row-actions"><button type="button" className="btn small" onClick={async () => {
      setError('');
      try { await input.setFrequency(Math.round(Number(frequency) * 1e6)); }
      catch (failure) { setError(String(failure)); }
    }}>Tune bridge</button></div>}
    {error && <p className="alert" role="alert">{error}</p>}
    <p className="note">Token from the bridge console. Chrome asks once for local-network access. For PCM, tune SDR++ first.</p>
  </>;
}
