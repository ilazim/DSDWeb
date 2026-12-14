export const cases = [
  { fixture: 'p25p1_c4fm_vc', label: 'P25 Phase 1 voice WAV', mode: '-f1', expected: 'Group Voice Channel User', wav: true },
  { fixture: 'dmr_voice_synth', label: 'DMR synthetic voice WAV', mode: '-fs', expected: 'Color Code=02 \\| VC6', wav: true },
  { fixture: 'dmr_1_48000', label: 'DMR off-air voice WAV', mode: '-fs -Z', expected: 'AMBE F839458F8C6180 err = \\[0\\] \\[0\\]', wav: true, external: true },
  { fixture: 'nxdn48', label: 'NXDN48 WAV', mode: '-fi', expected: 'Src=901', wav: true },
  { fixture: 'dstar', label: 'D-STAR WAV', mode: '-fd -Z', expected: 'AMBE F709018E901180 err = \\[0\\] \\[0\\]', wav: true },
  { fixture: 'ysf', label: 'YSF WAV', mode: '-fy', expected: 'V/D2 RID Mode Repeater CC', wav: true },
  { fixture: 'm17', label: 'M17 Codec2 voice I/Q', mode: '-fz -Z', expected: 'SRC: N0CALL', codec2: true },
];

export function resultStats(test, pcm, log, exit) {
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let peak = 0;
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    peak = Math.max(peak, Math.abs(samples.getInt16(offset, true)));
  }
  const matches = (log.match(new RegExp(test.expected, 'g')) ?? []).length;
  const codec2Lines = (log.match(/CODEC2:/g) ?? []).length;
  return {
    exit, matches, codec2Lines, pcmBytes: pcm.length, peak,
    pass: exit === 0 && matches > 0 && (!test.codec2 || codec2Lines > 0) && pcm.length % 2 === 0 && peak > 0,
  };
}
