// SPDX-License-Identifier: GPL-3.0-or-later
// CLI presets and their 8 kHz stdout channel counts, from dsd-neo's decode_mode.c and args.c.
export const voiceModes = {
  auto: { label: 'Auto', flag: '-fa', channels: 2 },
  'p25-phase1': { label: 'P25 Phase 1', flag: '-f1', channels: 1 },
  'p25-phase2': { label: 'P25 Phase 2', flag: '-f2', channels: 2 },
  dmr: { label: 'DMR', flag: '-fs', channels: 2 },
  nxdn48: { label: 'NXDN48', flag: '-fi', channels: 1 },
  nxdn96: { label: 'NXDN96', flag: '-fn', channels: 1 },
  dstar: { label: 'D-STAR', flag: '-fd', channels: 1 },
  ysf: { label: 'YSF', flag: '-fy', channels: 1 },
  dpmr: { label: 'dPMR', flag: '-fm', channels: 1 },
  m17: { label: 'M17', flag: '-fz', channels: 1 },
  edacs: { label: 'EDACS', flag: '-fh', channels: 1 },
  provoice: { label: 'ProVoice', flag: '-fp', channels: 1 },
  tetra: { label: 'TETRA', flag: '-fT', channels: 1, requiresIq: true },
} as const;

export type VoiceMode = keyof typeof voiceModes;
