// SPDX-License-Identifier: GPL-3.0-or-later
import { channelLabel, planFrom, type PlanSources, type SpanPlan } from '@dsdweb/shared';
import { useMemo, useState } from 'react';
import { loadRadioSettings, updateRadioSettings } from './radio-settings';
import { useReceiver } from './receiver-store';
import type { ChannelMap } from './trunking-lists';
import { Head, Outcome, Readout, mhz } from './ui';

/** The channels a plan covers, from the control channel and the selected map's rows. Grants seen this session add theirs. */
export function useSpanPlan(map: ChannelMap | undefined, granted: readonly number[]): SpanPlan | undefined {
  const controlHz = useReceiver((state) => state.system?.cc_freq_hz) || undefined;
  return useMemo(() => {
    const sources: PlanSources = { controlHz: controlHz || loadRadioSettings().frequencyHz, map: map?.entries, granted };
    return planFrom(sources);
  }, [controlHz, map, granted]);
}

const lcnList = (channels: SpanPlan['covered']) => channels.map((channel) => channelLabel(channel)).join(', ') || 'none';

/** Plan the tuner center and sample rate for the selected channel map, with a button that stores them as radio settings. */
export function SpanPlanPanel({ map }: { map?: ChannelMap }) {
  const grants = useReceiver((state) => state.grantedHz);
  const plan = useSpanPlan(map, grants);
  const [message, setMessage] = useState('');
  if (!plan) return <section aria-labelledby="span-plan-title"><Head title="Span plan" id="span-plan-title" />
    <p className="empty-row">Select a channel map or run a trunked system to plan a span.</p></section>;

  function apply() {
    updateRadioSettings({ sampleRate: plan!.rateHz, spanCenterHz: plan!.spanCenterHz, inband: true });
    setMessage('Saved to the radio settings. They apply the next time the decoder starts.');
  }

  return <section aria-labelledby="span-plan-title">
    <Head title="Span plan" id="span-plan-title">{plan.complete ? 'All channels fit' : `${plan.outside.length} outside`}</Head>
    <Readout label="Planned span" items={[
      ['Tuner center', `${mhz(plan.tunerHz)} MHz`],
      ['Sample rate', `${(plan.rateHz / 1e6).toFixed(3)} MS/s`],
      ['Usable span', `${mhz(plan.usable.low)} to ${mhz(plan.usable.high)} MHz`],
      ['Covered', lcnList(plan.covered)],
      ['Outside', lcnList(plan.outside)],
    ]} />
    <p className="note">Outside channels keep the hardware retune. Network and adjacent-site announcements are never added.</p>
    <div className="btns single">
      <button type="button" className="btn" onClick={apply}>Apply to radio settings</button>
    </div>
    <Outcome message={message} error="" />
  </section>;
}
