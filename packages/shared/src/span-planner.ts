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

/** The common R820T/R828D tuner range used by fixed captures; no direct sampling. */
export const fixedRtlMinHz = 28_800_000;
export const fixedRtlMaxHz = 1_766_000_000;
export const fixedRtlCenterToleranceHz = 500;
export const fixedRtlRateToleranceHz = 8;

export interface FixedSpanPlan { tunerHz: number; rateHz: number }

/** Plan a single physical center for every conventional carrier, with no partial coverage. */
export function planFixedSpan(frequencies: readonly number[]): FixedSpanPlan {
  if (!frequencies.length) throw new Error('Add at least one VFO.');
  if (frequencies.some(hz => !Number.isSafeInteger(hz) || hz < fixedRtlMinHz || hz > fixedRtlMaxHz)) {
    throw new Error('Enter each VFO frequency in MHz (28.8–1766, to the nearest Hz).');
  }
  if (new Set(frequencies).size !== frequencies.length) throw new Error('VFO frequencies must be distinct.');
  const sorted = [...frequencies].sort((a, b) => a - b);
  const low = sorted[0], high = sorted[sorted.length - 1];
  const midpoint = (low + high) / 2;

  function nearest(rateHz: number, margin: number) {
    const reach = (rateHz - (margin ? fixedRtlRateToleranceHz : 0)) * usableFraction / 2 - channelHalfHz - margin;
    const last = Math.min(fixedRtlMaxHz - margin, Math.floor(low + reach));
    let first = Math.max(fixedRtlMinHz + margin, Math.ceil(high - reach));
    if (first > last) return;
    let center: number | undefined;
    function consider(end: number) {
      if (first > end) return;
      const candidate = Math.min(end, Math.max(first, Math.ceil(midpoint - 0.5)));
      if (center === undefined || Math.abs(candidate - midpoint) < Math.abs(center - midpoint)) center = candidate;
    }

    // Sorted carrier frequencies give sorted DC exclusions. Visit the gaps between them,
    // including the exact DC guard boundary, without stepping through individual Hz.
    const guard = dcHalfHz + channelHalfHz + margin;
    for (const hz of sorted) {
      consider(Math.min(last, hz - guard));
      first = Math.max(first, hz + guard);
      if (first > last) break;
    }
    consider(last);
    return center;
  }

  // Prefer a center with room for hardware rounding. If necessary, still try a
  // mathematically valid tighter fit; the applied capture must pass fitsSpan again.
  for (const margin of [fixedRtlCenterToleranceHz, 0]) {
    for (const rateHz of planRates) {
      const tunerHz = nearest(rateHz, margin);
      if (tunerHz !== undefined && sorted.every(hz => fitsSpan(hz, tunerHz, rateHz))) return { tunerHz, rateHz };
    }
  }
  throw new Error('No supported RTL-SDR sample rate and center can fit every VFO clear of the capture edges and DC spur.');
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
