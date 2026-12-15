// SPDX-License-Identifier: GPL-3.0-or-later
import { channelEntrySchema, fitsSpan, type ChannelEntry, type RtlSdrSettings } from '@dsdweb/shared';

export const minMhz = 1;
export const maxMhz = 1766;
export const channelModes = channelEntrySchema.shape.mode.options;

export interface Draft { channel_number: string; mhz: string; name: string; mode: string }

export const toDraft = (entry: ChannelEntry): Draft => ({
  channel_number: String(entry.channel_number), mhz: (entry.frequency_hz / 1e6).toFixed(6), name: entry.name, mode: entry.mode,
});

/** Validates a draft against the other rows of the map; `skip` is the index being edited. */
export function validateDraft(draft: Draft, entries: readonly ChannelEntry[], skip = -1):
  { entry: ChannelEntry; error?: undefined } | { entry?: undefined; error: string } {
  const lcn = draft.channel_number.trim();
  if (!/^\d+$/.test(lcn)) return { error: 'LCN must be a whole number.' };
  if (entries.some((entry, i) => i !== skip && entry.channel_number === Number(lcn))) return { error: `LCN ${lcn} is already in this map.` };
  const text = draft.mhz.trim();
  const value = Number(text);
  if (!text || !Number.isFinite(value) || value < minMhz || value > maxMhz) return { error: `Frequency must be ${minMhz} to ${maxMhz} MHz.` };
  const parsed = channelEntrySchema.safeParse({ channel_number: Number(lcn), frequency_hz: Math.round(value * 1e6),
    name: draft.name.trim(), mode: draft.mode });
  return parsed.success ? { entry: parsed.data } : { error: 'Check the LCN range, name (no commas, 63 bytes) and mode.' };
}

/** Rows keep any extra stored fields; only the edited columns change. */
export const withEntry = (entries: readonly ChannelEntry[], entry: ChannelEntry, index = -1): ChannelEntry[] =>
  index < 0 ? [...entries, entry] : entries.map((old, i) => i === index ? { ...old, ...entry } : old);

export const withoutEntry = (entries: readonly ChannelEntry[], index: number) => entries.filter((_, i) => i !== index);

/** Usable span is about 80% of the sample rate, centered on the tuner frequency. */
export function tunerSpan(centerHz: number, sampleRate: number) {
  const half = sampleRate * 0.8 / 2;
  return { low: centerHz - half, high: centerHz + half };
}

export const inSpan = (entry: ChannelEntry, span: { low: number; high: number }) =>
  entry.frequency_hz >= span.low && entry.frequency_hz <= span.high;

/**
 * The span the next start captures: with in-band follow and a span plan that still holds the start channel, the planned
 * tuner (span centre plus Fs/4) with the plan's DC and edge clearance; otherwise around the start channel.
 */
export function radioSpan({ frequencyHz, sampleRate, inband, spanCenterHz }: Pick<RtlSdrSettings, 'frequencyHz' | 'sampleRate' | 'inband' | 'spanCenterHz'>) {
  const tunerHz = spanCenterHz ? spanCenterHz + sampleRate / 4 : 0;
  if (inband && tunerHz && fitsSpan(frequencyHz, tunerHz, sampleRate)) {
    return { ...tunerSpan(tunerHz, sampleRate), centerHz: tunerHz, covers: (entry: ChannelEntry) => fitsSpan(entry.frequency_hz, tunerHz, sampleRate) };
  }
  const span = tunerSpan(frequencyHz, sampleRate);
  return { ...span, centerHz: frequencyHz, covers: (entry: ChannelEntry) => inSpan(entry, span) };
}
