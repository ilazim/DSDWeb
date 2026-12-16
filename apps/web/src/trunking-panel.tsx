// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand, ApiResponse } from '@dsdweb/shared';
import type { LaneView } from '@dsdweb/trunking';
import { selectGroup, selectMap, selectedGroup, selectedMap, useLists } from './lists-store';
import { setPolicy, usePolicy } from './follow-policy';
import { updateRadioSettings, useRadioSettings } from './radio-settings';
import { useReceiver } from './receiver-store';
import { channelCsv, groupCsv } from './trunking-lists';
import { Head, Outcome, Readout, Row, mhz, useRunner } from './ui';

export interface TrunkProps { command: ApiCommand; radioRunning: boolean; rigctl?: boolean }

export async function queued(result: Promise<ApiResponse>) {
  const reply = await result;
  if (!reply.ok) throw new Error(reply.error.message);
}

/** Trunking availability and tuner state derived from decoder telemetry. */
export function useTrunk({ radioRunning, rigctl = false }: Pick<TrunkProps, 'radioRunning' | 'rigctl'>) {
  const status = useReceiver((state) => state.status);
  const system = useReceiver((state) => state.system);
  const available = radioRunning && status?.available;
  const enabled = Boolean(available && status.trunking === true);
  const canTune = Boolean(available && (status.tunable || rigctl));
  const tuned = Boolean(enabled && status?.available && status.trunk_tuned);
  const cc = enabled && status?.available ? status.cc_freq_hz ?? system?.cc_freq_hz : undefined;
  const vc = tuned && status?.available ? status.vc_freq_hz ?? system?.vc_freq_hz : undefined;
  const state = !enabled ? 'Off' : tuned ? 'Following voice' : cc ? 'Monitoring control' : 'Acquiring control';
  const inband = enabled && status?.available ? status.inband ?? system?.inband ?? undefined : undefined;
  const path = vc && inband ? (inband.mode === 'in_band' ? 'In span (no retune)' : inband.mode === 'retuned' ? 'Retuned' : undefined) : undefined;
  return { enabled, canTune, cc, vc, state, inband, path };
}

export async function applySelectedLists(command: ApiCommand) {
  const map = selectedMap();
  const group = selectedGroup();
  await queued(map ? command('import_channel_map', { csv: channelCsv(map) }) : command('import_channel_map_clear'));
  await queued(group ? command('import_group_list', { csv: groupCsv(group.rows) }) : command('import_group_list_clear'));
}

const policyRows = [
  ['followListed', 'Follow listed', 'Follow only listed talkgroups'],
  ['skipEncrypted', 'Skip encrypted', 'Skip encrypted calls without a key'],
  ['muteEncrypted', 'Mute encrypted', 'Mute encrypted audio'],
] as const;

/** Follow and mute policy. The decoder reads it at start, so a change applies on the next start. */
export function PolicyRows({ hasGroup, live }: { hasGroup: boolean; live?: boolean }) {
  const policy = usePolicy();
  return <>
    {policyRows.map(([key, label, name]) => <div className="kv" key={key}>
      <span className="k">{label}</span>
      <span className="pick">
        <button type="button" className="tag" aria-label={name} aria-pressed={policy[key]} data-on={policy[key]}
          onClick={() => setPolicy({ [key]: !policy[key] })}>{policy[key] ? 'On' : 'Off'}</button>
        {key === 'followListed' && policy.followListed && !hasGroup && <span className="dim">Select a group list</span>}
      </span>
    </div>)}
    <p className="note">{live ? 'Applies to the running voice decoders.' : 'Applies the next time the decoder starts.'}</p>
  </>;
}

/** In-band follow: grants inside the captured span move the mixer instead of retuning. Read when the decoder starts. */
export function InbandRow() {
  const { inband } = useRadioSettings();
  const on = inband === true;
  return <>
    <div className="kv">
      <span className="k">In-band follow</span>
      <span className="pick">
        <button type="button" className="tag" aria-label="Follow grants inside the captured span without retuning" aria-pressed={on} data-on={on}
          onClick={() => updateRadioSettings({ inband: !on })}>{on ? 'On' : 'Off'}</button>
      </span>
    </div>
    <p className="note">Applies the next time the decoder starts. Channels outside the span still retune in single-decoder mode.</p>
  </>;
}

/** The Monitor's trunking block: follow state, tuner channels, the active lists and the main actions. */
export function TrunkingPanel({ command, radioRunning, rigctl = false, lanes, controlHz, outsideHz, laneError, spanControls }: TrunkProps & {
  lanes?: readonly LaneView[]; controlHz?: number; outsideHz?: number; laneError?: string;
  spanControls?: { hold(tg: number | null): void; skip(callId: string): void; lockout(tg: number): void };
}) {
  const { maps, groups, mapId, groupId } = useLists();
  const { enabled, canTune, cc, vc, state, path } = useTrunk({ radioRunning, rigctl });
  const { busy, message, error, run } = useRunner();
  const map = maps.find((list) => list.id === mapId);
  const group = groups.find((list) => list.id === groupId);
  const activeLanes = lanes?.filter(lane => lane.carrierHz !== null) ?? [];

  return <section aria-labelledby="trunking-title">
    <Head title="Trunking" id="trunking-title"><span className={enabled || lanes ? 'ok' : 'dim'}>{lanes ? 'Simultaneous' : state}</span></Head>
    <Readout label="Trunking status" items={[
      ['Tune state', lanes ? 'Monitoring control' : state],
      ['Control channel', (lanes ? controlHz : cc) ? `${mhz(lanes ? controlHz : cc)} MHz` : '—'],
      lanes ? ['Voice decoders', `${activeLanes.length} tuned · ${lanes.length - activeLanes.length} idle`] : ['Voice channel', vc ? `${mhz(vc)} MHz` : '—'],
      ...(outsideHz ? [['Latest outside span', `${mhz(outsideHz)} MHz`] as [string, string]] : []),
      ...(!lanes && path ? [['Voice channel path', path] as [string, string]] : []),
    ]} />
    {Boolean(lanes?.length) && <ul aria-label="Voice decoders" className="note">
      {lanes?.map(lane => <li key={lane.id}>
        <b>{lane.carrierHz === null ? 'Idle decoder' : `${mhz(lane.carrierHz)} MHz`}</b>
        {lane.state !== 'idle' && ` · ${lane.state === 'hangtime' ? 'Hangtime' : !lane.ready ? 'Starting' : lane.state === 'assigned' ? 'Acquiring voice' : 'Receiving'}`}
        {lane.calls.length > 0 && <ul>{lane.calls.map(call => <li key={call.callId}>
          {call.slot === null ? 'FDMA' : `Slot ${call.slot + 1}`} · {call.kind === 'private' ? 'ID' : 'TG'} {call.tg}
          {call.src !== null && ` · Source ${call.src}`}{call.enc && ' · ENC'}{call.muted && ' · Muted'}
          {call.priority > 0 && ` · Priority ${call.priority}`}
          {spanControls && call.state === 'active' && call.kind === 'group' && <span className="row-actions">
            <button type="button" className="btn small" onClick={() => spanControls.hold(call.tg)}>Hold</button>
            <button type="button" className="btn small" onClick={() => spanControls.skip(call.callId)}>Skip</button>
            <button type="button" className="btn small" onClick={() => spanControls.lockout(call.tg)}>Lock out</button>
          </span>}
        </li>)}</ul>}
      </li>)}
    </ul>}
    {laneError && <p className="alert" role="alert">{laneError}</p>}
    <Row label="Channel map">
      <span className="pick">
        <select aria-label="Channel map" value={mapId} disabled={busy} onChange={(event) => selectMap(event.target.value)}>
          <option value="">None</option>{maps.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
        </select>
        <span className="dim">({map?.entries.length ?? 0})</span>
      </span>
    </Row>
    <Row label="Group list">
      <span className="pick">
        <select aria-label="Group list" value={groupId} disabled={busy} onChange={(event) => selectGroup(event.target.value)}>
          <option value="">None</option>{groups.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
        </select>
        <span className="dim">({group?.rows.length ?? 0})</span>
      </span>
    </Row>
    <PolicyRows hasGroup={Boolean(group)} live={Boolean(lanes)} />
    {spanControls && lanes && <div className="btns single">
      <button type="button" className="btn" disabled={!radioRunning} onClick={() => spanControls.hold(null)}>Release hold</button>
    </div>}
    {!lanes && <InbandRow />}
    {!lanes && <div className="btns">
      <button type="button" className="btn" disabled={!canTune || busy} onClick={() => void run(async () => {
        if (!enabled && (selectedMap() || selectedGroup())) await applySelectedLists(command);
        await queued(command('trunk_set', { value: enabled ? 0 : 1 }));
      }, enabled ? 'Disable requested.' : 'Enable requested. The decoder reports when it is following.')}>
        {enabled ? 'Disable trunking' : 'Enable trunking'}
      </button>
      <button type="button" className="btn" disabled={!enabled || busy}
        onClick={() => void run(() => queued(command('tg_hold_set', { value: 0 })), 'Hold release queued.')}>Release hold</button>
    </div>}
    <div className="btns single">
      <button type="button" className="btn" disabled={!(lanes ? radioRunning : canTune) || busy}
        onClick={() => void run(() => applySelectedLists(command), 'List changes queued. Check decoder status for the import result.')}>Apply lists</button>
    </div>
    <Outcome message={message} error={error} />
  </section>;
}
