// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReactNode } from 'react';
import { useReceiver } from './receiver-store';
import { Head, Readout } from './ui';

/** `ppmApplied` is the tuner's current PPM when auto-PPM has moved it off the starting value. */
export function QualityPanel({ ppmApplied }: { ppmApplied?: number }) {
  const metrics = useReceiver((state) => state.metrics);
  const quality = useReceiver((state) => state.quality);
  const health = metrics?.decode_health;
  const ppm = metrics?.auto_ppm_enabled === undefined ? '—' : !metrics.auto_ppm_enabled ? 'Off'
    : !metrics.auto_ppm_locked ? (ppmApplied ? `Tracking · ${ppmApplied > 0 ? '+' : ''}${ppmApplied} ppm` : 'Acquiring') : `Locked${metrics.auto_ppm_locked_ppm == null ? '' : ` · ${metrics.auto_ppm_locked_ppm} ppm`}`;
  const items: [string, ReactNode][] = [
    ['SNR', metrics?.snr_db == null ? '—' : `${metrics.snr_db.toFixed(1)} dB`],
    ['Auto-PPM', ppm],
  ];
  if (health) {
    items.push(['P1 FEC', `${health.p25p1_fec_ok} / ${health.p25p1_fec_err}`],
      ['P2 FACCH', `${health.p25p2_facch_ok} / ${health.p25p2_facch_err}`],
      ['P2 SACCH', `${health.p25p2_sacch_ok} / ${health.p25p2_sacch_err}`],
      ['P2 voice err', String(health.p25p2_voice_err)]);
  }
  if (quality?.valid) {
    for (const [label, fec] of [['CC FEC', quality.cc_fec], ['Voice FEC', quality.voice_fec], ['RS', quality.rs]] as const) {
      if (fec?.valid) items.push([label, `${fec.ok} / ${fec.err}`]);
    }
    [quality.p1_voice, ...(quality.p2_voice ?? [])].forEach((voice, i) => {
      if (voice?.valid) items.push([i === 0 ? 'P1 err/frame' : `P2 s${i} err/fr`, `${voice.errs_per_frame.toFixed(2)} (${voice.samples})`]);
    });
  }
  return <section aria-labelledby="quality-title">
    <Head title="Quality" id="quality-title"><span className="muted">ok / err</span></Head>
    <Readout items={items} />
  </section>;
}
