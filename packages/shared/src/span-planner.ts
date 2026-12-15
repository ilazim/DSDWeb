// SPDX-License-Identifier: GPL-3.0-or-later
import type { ChannelEntry } from './sync-rows';

/** Sample rates the planner may pick, lowest first: the rates the decoder's rate chain prefers (1.152 is the one in use here). */
export const planRates = [1_024_000, 1_152_000, 1_200_000, 1_536_000, 1_920_000, 2_048_000, 2_400_000] as const;

/** Each channel keeps half its width (12.5 kHz) clear of the tuner's DC spur (10 kHz either side) and of the span's edges. */
export const channelHalfHz = 12_500;
export const dcHalfHz = 10_000;
/** The usable span is 80% of the sample rate, centered on the tuner. */
export const usableFraction = 0.8;

export interface PlanChannel { hz: number; lcn?: number }

export interface SpanPlan {
  rateHz: number;
  /** The frequency the tuner is programmed to; the DC spur sits here. */
  tunerHz: number;
  /** The value for `--rtl-span-center`: the tuner frequency less Fs/4, which the decoder adds back when it tunes. */
  spanCenterHz: number;
  usable: { low: number; high: number };
  control?: PlanChannel;
  covered: PlanChannel[];
  outside: PlanChannel[];
  /** The control channel and every channel fit. */
  complete: boolean;
}

/** Whether a channel is clear of the DC spur and the edges when the tuner sits at `tunerHz` and samples at `rateHz`. */
export function fitsSpan(hz: number, tunerHz: number, rateHz: number) {
  const distance = Math.abs(hz - tunerHz);
  return distance >= dcHalfHz + channelHalfHz && distance + channelHalfHz <= rateHz * usableFraction / 2;
}

const label = (channel: PlanChannel) => channel.lcn === undefined ? `${(channel.hz / 1e6).toFixed(4)} MHz` : `LCN ${channel.lcn}`;
export const channelLabel = label;

function distinct(channels: readonly PlanChannel[]) {
  const seen = new Map<number, PlanChannel>();
  for (const channel of channels) {
    const kept = seen.get(channel.hz);
    if (!kept) seen.set(channel.hz, channel);
    else if (kept.lcn === undefined && channel.lcn !== undefined) seen.set(channel.hz, channel);
  }
  return [...seen.values()].sort((a, b) => a.hz - b.hz);
}

/**
 * Picks the lowest sample rate, and a tuner frequency, that put the control channel and as many of `channels` as the
 * widest rate can inside the usable span. Without a control channel the best-covered tuner frequency is chosen.
 */
export function planSpan(controlHz: number | undefined, channels: readonly PlanChannel[]): SpanPlan | undefined {
  const all = distinct([...(controlHz ? [{ hz: controlHz }] : []), ...channels]);
  if (!all.length) return undefined;
  const low = all[0].hz;
  const high = all[all.length - 1].hz;
  const best = (rateHz: number) => {
    let found: { count: number; margin: number; tunerHz: number } | undefined;
    const reach = rateHz * usableFraction / 2;
    for (let tunerHz = low - reach; tunerHz <= high + reach; tunerHz += 500) {
      if (controlHz && !fitsSpan(controlHz, tunerHz, rateHz)) continue;
      let count = 0;
      let margin = Infinity;
      for (const { hz } of all) {
        if (!fitsSpan(hz, tunerHz, rateHz)) continue;
        count++;
        const distance = Math.abs(hz - tunerHz);
        margin = Math.min(margin, distance - dcHalfHz - channelHalfHz, reach - channelHalfHz - distance);
      }
      if (count && (!found || count > found.count || (count === found.count && margin > found.margin))) found = { count, margin, tunerHz };
    }
    return found;
  };
  const results = planRates.map((rateHz) => ({ rateHz, best: best(rateHz) }));
  const most = Math.max(...results.map((result) => result.best?.count ?? 0));
  const pick = results.find((result) => result.best?.count === most);
  if (!pick?.best) return undefined;
  const { rateHz } = pick;
  const tunerHz = Math.round(pick.best.tunerHz);
  const covered = all.filter(({ hz }) => fitsSpan(hz, tunerHz, rateHz));
  const outside = all.filter(({ hz }) => !fitsSpan(hz, tunerHz, rateHz));
  const reach = rateHz * usableFraction / 2;
  return { rateHz, tunerHz, spanCenterHz: tunerHz - rateHz / 4, usable: { low: tunerHz - reach, high: tunerHz + reach },
    control: controlHz ? all.find((channel) => channel.hz === controlHz) : undefined, covered, outside, complete: !outside.length };
}

export interface PlanSources {
  controlHz?: number;
  /** The selected channel map's rows. */
  map?: readonly Pick<ChannelEntry, 'channel_number' | 'frequency_hz'>[];
  /** Frequencies a grant sent the receiver to (`vc_freq_hz` over a session), which are channels whether or not a map names them. */
  granted?: readonly number[];
  /**
   * Frequencies only a neighbour or adjacent-site announcement named. They never add a channel to the plan; a mapped row
   * among them counts only once a grant names it.
   */
  announced?: readonly number[];
}

/** The channels a plan covers: the control channel, the user's map rows and granted frequencies, never an announcement alone. */
export function planChannels({ map = [], granted = [], announced = [] }: PlanSources): PlanChannel[] {
  const granting = new Set(granted);
  const heard = new Set(announced);
  const rows = map.filter((row) => row.frequency_hz > 0 && (!heard.has(row.frequency_hz) || granting.has(row.frequency_hz)))
    .map((row) => ({ hz: row.frequency_hz, lcn: row.channel_number }));
  return [...rows, ...granted.filter((hz) => hz > 0).map((hz) => ({ hz }))];
}

export const planFrom = (sources: PlanSources) => planSpan(sources.controlHz, planChannels(sources));
