// SPDX-License-Identifier: GPL-3.0-or-later
import { fitsSpan, type RtlSdrSettings } from '@dsdweb/shared';

/**
 * `--rtl-inband`, and the planned span centre when the start channel still fits it (a stale plan, after the frequency or
 * rate changed, would open the radio off its channel). Nothing unless in-band following is on: the decoder default is a
 * hardware retune.
 */
export function inbandArgs(settings: Pick<RtlSdrSettings, 'inband' | 'spanCenterHz' | 'frequencyHz' | 'sampleRate'>) {
  if (!settings.inband) return [];
  const { spanCenterHz: center, frequencyHz, sampleRate } = settings;
  const planned = Number.isInteger(center) && center! > 0 && fitsSpan(frequencyHz, center! + sampleRate / 4, sampleRate);
  return ['--rtl-inband', ...(planned ? ['--rtl-span-center', String(center)] : [])];
}
