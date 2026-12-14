// SPDX-License-Identifier: GPL-3.0-or-later
// The terminal's protocol names and the polarity/frame variants in dsd-neo's synctype_ids.h.
const labels: Partial<Record<number, string>> = {
  0: '+P25p1', 1: '-P25p1',
  2: '+X2TDMA DATA', 3: '-X2TDMA VOICE', 4: '+X2TDMA VOICE', 5: '-X2TDMA DATA',
  6: '+DSTAR VOICE', 7: '-DSTAR VOICE',
  8: '+M17 STR', 9: '-M17 STR',
  10: '+DMR BS DATA', 11: '-DMR BS VOICE', 12: '+DMR BS VOICE', 13: '-DMR BS DATA',
  14: '+ProVoice', 15: '-ProVoice',
  16: '+M17 LSF', 17: '-M17 LSF',
  18: '+DSTAR HEADER', 19: '-DSTAR HEADER',
  20: '+dPMR FS1', 21: '+dPMR FS2', 22: '+dPMR FS3', 23: '+dPMR FS4',
  24: '-dPMR FS1', 25: '-dPMR FS2', 26: '-dPMR FS3', 27: '-dPMR FS4',
  28: '+NXDN', 29: '-NXDN', 30: '+YSF', 31: '-YSF',
  32: 'DMR MS VOICE', 33: 'DMR MS DATA', 34: 'DMR RC DATA',
  35: '+P25p2', 36: '-P25p2', 37: '+EDACS', 38: '-EDACS',
  39: 'ANALOG', 40: 'DIGITAL',
  41: '+TETRA NDB', 42: '-TETRA NDB', 43: '+TETRA SB', 44: '-TETRA SB',
  76: '+M17 BRT', 77: '-M17 BRT', 86: '+M17 PKT', 87: '-M17 PKT',
  98: '+M17 PRE', 99: '-M17 PRE', 100: '+M17 EOT', 101: '-M17 EOT',
};

export function syncLabel(sync: number | undefined) {
  if (sync === undefined) return '—';
  return sync < 0 ? 'Searching' : labels[sync] ?? `Unknown (${sync})`;
}
