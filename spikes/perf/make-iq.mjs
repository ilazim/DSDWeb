import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../../third_party/dsd-neo-wt/perf/tests/fixtures/iq');
const seconds = Number(process.argv[2] ?? 120);
if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error('Specify whole seconds > 0');
const protocols = {
  p25: 'p25p1_c4fm_vc', dmr: 'dmr_voice_synth', tetra: 'tetra_call_real_air_72k',
};
const rates = [1024000, 2048000, 2400000];
const dir = join(here, 'data');
mkdirSync(dir, { recursive: true });
const log = openSync(join(dir, `generate-${seconds}.txt`), 'w');

// Windowed-sinc interpolation uses a phase lookup table to avoid re-evaluating
// trigonometry for every sample. Wrap the source (not the offset or noise).
const phases = 256;
const radius = 8;
const kernel = Array.from({ length: phases }, (_, phase) => {
  const taps = Array.from({ length: radius * 2 }, (_, i) => {
    const x = i - radius + 1 - phase / phases;
    const p = Math.PI * x;
    return (p === 0 ? 1 : Math.sin(p) / p) * (0.5 + 0.5 * Math.cos(p / radius));
  });
  const sum = taps.reduce((a, b) => a + b);
  return taps.map((t) => t / sum);
});

// Seeded Gaussian noise lookup (sigma 3 cu8 counts per quadrature); a new
// random pair is chosen at every output sample, even across fixture wraps.
let rng = 0x327aa120;
function random() {
  rng ^= rng << 13;
  rng ^= rng >>> 17;
  rng ^= rng << 5;
  return rng >>> 0;
}
const noise = Float32Array.from({ length: 65536 }, () => {
  const u = (random() + 1) / 4294967297;
  const v = random() / 4294967296;
  return 3 * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
});
const quantize = (x) => Math.max(0, Math.min(255, Math.round(x + 127.5)));

for (const [protocol, fixture] of Object.entries(protocols)) {
  for (const rate of rates) {
    if (process.argv[3] && protocol !== process.argv[3]) continue;
    if (process.argv[4] && rate !== Number(process.argv[4])) continue;
    rng = 0x327aa120;
    const meta = JSON.parse(readFileSync(join(fixtures, `${fixture}.iq.json`), 'utf8'));
    const raw = readFileSync(join(fixtures, meta.data_file));
    const length = raw.length / 2;
    const srcRate = meta.sample_rate_hz;
    // Pad both sides with the wrapped source to keep the inner loop contiguous.
    const source = Float32Array.from({ length: raw.length + radius * 4 }, (_, i) =>
      (raw[(i + raw.length - radius * 2) % raw.length] - 127.5) * 0.8);
    const block = Buffer.allocUnsafe(rate * 2);
    const path = join(dir, `${protocol}-${rate}-${seconds}s.iq`);
    const fd = openSync(path, 'w');
    try {
      for (let sec = 0; sec < seconds; sec++) {
        for (let n = 0; n < rate; n++) {
          const pos = ((sec * srcRate) % length + n * srcRate / rate) % length;
          const index = Math.floor(pos);
          const taps = kernel[Math.floor((pos - index) * phases)];
          let i = 0, q = 0;
          for (let k = 0, j = (index + 1) * 2; k < taps.length; k++, j += 2) {
            i += taps[k] * source[j];
            q += taps[k] * source[j + 1];
          }
          // Place the signal at -Fs/4. Replay's +Fs/4 mixer undoes this.
          const rotatedI = n & 1 ? q : i;
          const rotatedQ = n & 1 ? -i : q;
          const sign = n & 2 ? -1 : 1;
          const pair = random();
          block[2 * n] = quantize(sign * rotatedI + noise[pair & 65535]);
          block[2 * n + 1] = quantize(sign * rotatedQ + noise[pair >>> 16]);
        }
        writeSync(fd, block);
      }
    } finally {
      closeSync(fd);
    }
    const decimation = Math.pow(2, Math.floor(Math.log2(rate / srcRate)));
    const demodRate = rate / decimation;
    const gcd = (a, b) => b === 0 ? a : gcd(b, a % b);
    const div = gcd(srcRate, demodRate);
    const sidecar = {
      ...meta, source_backend: 'rtl_usb', source_args: 'synthetic, not USB hardware',
      sample_rate_hz: rate, nominal_rate_hz: rate, capture_rate_device_forced: true,
      capture_center_frequency_hz: meta.center_frequency_hz + rate / 4,
      base_decimation: decimation, demod_rate_hz: demodRate, dsp_rate_hz: srcRate,
      iq_step_l: srcRate / div, iq_step_m: demodRate / div, iq_step_approx_ppm: 0,
      fs4_shift_enabled: true, combine_rotate_enabled: true,
      data_file: basename(path), data_bytes: seconds * rate * 2,
      notes: `Synthetic ${fixture}, interpolated, then moved to -Fs/4 with seeded additive Gaussian noise`,
    };
    writeFileSync(`${path}.json`, JSON.stringify(sidecar, null, 2));
    const line = `${sidecar.data_file}: ${seconds} s, ${sidecar.data_bytes} bytes, Fs/${decimation} to ${demodRate} Hz then ${sidecar.iq_step_l}/${sidecar.iq_step_m} to ${srcRate} Hz`;
    writeSync(log, `${line}\n`);
    console.log(line);
  }
}
closeSync(log);
