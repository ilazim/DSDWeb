// SPDX-License-Identifier: GPL-3.0-or-later
import { Head, mhz } from './ui';
import type { VfoView } from './multi-vfo';

export function MultiVfoPanel({ lanes, solo, setSolo }: {
  lanes: readonly VfoView[]; solo?: number; setSolo(freqHz: number | undefined): void;
}) {
  return <section aria-labelledby="multi-vfo-title">
    <Head title="Multi-VFO · Conventional DMR" id="multi-vfo-title" />
    <p className="note">{solo === undefined ? 'Mixing clear calls locally.' : `Listening only to ${mhz(solo, 6)} MHz.`} Other VFOs keep decoding when you solo a carrier.</p>
    <ul aria-label="VFO decoders" className="grid gap-2">
      {lanes.map(lane => {
        const frequency = `${mhz(lane.freqHz, 6)} MHz`;
        return <li key={lane.freqHz} aria-label={frequency}>
          <div className="flex flex-wrap items-center gap-2">
            <b className="mono">{frequency}</b>
            <span>{lane.state}</span>
            <button type="button" className="tag" aria-label={`Solo ${frequency}`} aria-pressed={solo === lane.freqHz}
              disabled={lane.state !== 'Ready'} onClick={() => setSolo(solo === lane.freqHz ? undefined : lane.freqHz)}>Solo</button>
          </div>
          {lane.error && <p className="alert">{lane.error}</p>}
          {!!lane.droppedBlocks && <p className="alert">{lane.droppedBlocks.toLocaleString()} decoder input blocks dropped.</p>}
          {lane.calls.map(call => <div key={call.callId} className="note">
            Slot {(call.slot ?? 0) + 1} · TG {call.tg ?? '—'} · Source {call.src ?? '—'}{call.enc !== false && ' · Muted'}
          </div>)}
        </li>;
      })}
    </ul>
  </section>;
}
