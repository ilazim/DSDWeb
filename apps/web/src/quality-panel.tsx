// SPDX-License-Identifier: GPL-3.0-or-later
import { useReceiver } from './receiver-store';

export function QualityPanel() {
  const metrics = useReceiver((state) => state.metrics);
  const quality = useReceiver((state) => state.quality);
  const health = metrics?.decode_health;
  const ppm = metrics?.auto_ppm_enabled === undefined ? '—' : !metrics.auto_ppm_enabled ? 'Off'
    : !metrics.auto_ppm_locked ? 'Acquiring' : `Locked${metrics.auto_ppm_locked_ppm == null ? '' : ` · ${metrics.auto_ppm_locked_ppm} ppm`}`;
  return <section className="panel" aria-labelledby="quality-title">
    <div className="section-index">08 / DECODE HEALTH</div>
    <h2 id="quality-title">Signal quality</h2>
    <dl className="readout mt-3">
      <div><dt>SNR</dt><dd>{metrics?.snr_db == null ? '—' : `${metrics.snr_db.toFixed(1)} dB`}</dd></div>
      <div><dt>Auto-PPM</dt><dd>{ppm}</dd></div>
      {health && <>
        <div><dt>P25p1 FEC · OK / errors</dt><dd>{health.p25p1_fec_ok} / {health.p25p1_fec_err}</dd></div>
        <div><dt>P25p2 FACCH · OK / errors</dt><dd>{health.p25p2_facch_ok} / {health.p25p2_facch_err}</dd></div>
        <div><dt>P25p2 SACCH · OK / errors</dt><dd>{health.p25p2_sacch_ok} / {health.p25p2_sacch_err}</dd></div>
        <div><dt>P25p2 voice errors</dt><dd>{health.p25p2_voice_err}</dd></div>
      </>}
      {quality?.valid && <>
        {([['Control FEC', quality.cc_fec], ['Voice FEC', quality.voice_fec], ['Reed–Solomon', quality.rs]] as const)
          .map(([label, fec]) => fec?.valid && <div key={label}><dt>{label} · OK / errors</dt><dd>{fec.ok} / {fec.err}</dd></div>)}
        {[quality.p1_voice, ...(quality.p2_voice ?? [])].map((voice, i) => voice?.valid && <div key={i}>
          <dt>{i === 0 ? 'P25p1' : `P25p2 slot ${i}`} errors/frame</dt><dd>{voice.errs_per_frame.toFixed(2)} ({voice.samples} samples)</dd>
        </div>)}
      </>}
    </dl>
  </section>;
}
