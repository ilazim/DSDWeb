export const modes = {
  p25: { flag: '-f1', pattern: 'Group Voice Channel User' },
  dmr: { flag: '-fs', pattern: 'Color Code=02 \\| VC6' },
  tetra: { flag: '-fT', pattern: '\\[TETRA TCH/FS\\] CC=1  dec_bits=274  crc=ok' },
};

export function replayArgs(mode, sidecar, pacing) {
  return ['--frontend', 'none', modes[mode].flag, '-Z', '-o', 'null', '--iq-replay', sidecar,
    '--iq-replay-rate', pacing];
}

export function decodeSummary(mode, log) {
  const text = log.replace(/\x1b\[[0-9;]*m/g, '');
  return {
    matches: (text.match(new RegExp(modes[mode].pattern, 'g')) ?? []).length,
    samples: Number(text.match(/end of capture after (\d+) samples/)?.[1] ?? 0),
    chain: text.match(/Rate chain: .*$/m)?.[0],
    warnings: text.split('\n').filter((s) => /overrun|overflow|dropped|drops|permission denied/i.test(s)).slice(0, 20),
  };
}
