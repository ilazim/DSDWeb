// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { saveRadioNames, useRadioNames } from './radio-names';
import type { useReceiver } from './receiver-store';
import { csvLimit } from './trunking-lists';
import { Head, Outcome, Row, useRunner } from './ui';

export function RadioNamesPanel({ receiver, store }: { receiver: string; store: typeof useReceiver }) {
  const calls = store((state) => state.calls);
  const events = store((state) => state.events);
  const lists = useRadioNames((state) => state.receivers.get(receiver));
  const [selected, setSelected] = useState('');
  const scopes = [...new Set([...calls, ...events].flatMap(({ radio_scope }) => radio_scope ? [radio_scope] : []))];
  for (const scope of lists?.keys() ?? []) if (!scopes.includes(scope)) scopes.push(scope);
  // Pin the scope once the host interacts with the editor; new telemetry may reorder the options.
  const scope = selected || scopes[0];
  if (scope && !scopes.includes(scope)) scopes.push(scope);
  const saved = scope ? lists?.get(scope)?.csv : undefined;

  return <section aria-label="Radio names">
    <Head title="Radio names" />
    <p className="note">Names apply to this receiver and the selected system. Clients who can see a call or event can see its source name.</p>
    {scope ? <div onFocusCapture={() => setSelected(scope)} onPointerDownCapture={() => setSelected(scope)}>
      <Row label="Radio name system"><select value={scope} onChange={(event) => setSelected(event.target.value)}>
        {scopes.map((value) => <option key={value}>{value}</option>)}
      </select></Row>
      <EditNames key={scope} receiver={receiver} scope={scope} saved={saved} />
    </div> : <p className="empty-row">Decode a radio ID on an identified system to add names for it.</p>}
  </section>;
}

function EditNames({ receiver, scope, saved }: { receiver: string; scope: string; saved?: string }) {
  const { busy, error, message, run } = useRunner();
  const [draft, setDraft] = useState<string>();
  const csv = draft ?? saved ?? 'id,name\n';
  return <>
    <Row label="Import source ID CSV"><input type="file" accept=".csv,text/csv" className="filepick" disabled={busy} onChange={(event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) void run(async () => {
        if (file.size > csvLimit) throw new Error('Choose a CSV of 128 KiB or less.');
        await saveRadioNames(receiver, scope, await file.text());
        setDraft(undefined);
      }, 'Imported radio names.');
    }} /></Row>
    <textarea className="code" aria-label="Radio names CSV" rows={5} value={csv} spellCheck={false} disabled={busy}
      onChange={(event) => setDraft(event.target.value)} />
    <p className="note">Use <code>id,name</code> with one row per ID, range or digit pattern. Extra CSV columns do not change decoder policy.</p>
    <div className="btns">
      <button type="button" className="btn" disabled={busy || draft === undefined || draft === saved}
        onClick={() => void run(async () => { await saveRadioNames(receiver, scope, csv); setDraft(undefined); }, 'Saved radio names.')}>Save radio names</button>
      <button type="button" className="btn" disabled={busy || saved === undefined}
        onClick={() => void run(async () => { await saveRadioNames(receiver, scope, ''); setDraft(undefined); }, 'Cleared radio names.')}>Clear radio names</button>
    </div>
    <Outcome message={message} error={error} />
  </>;
}
