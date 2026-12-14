// SPDX-License-Identifier: GPL-3.0-or-later
import type { VisualReader } from '@dsdweb/engine';
import { useEffect, useRef, useState } from 'react';

// Canvas colors follow the active theme's CSS variables; read again on each theme change.
const palette: { background: string; trace: string; grid: string; rgb: readonly [number, number, number] } =
  { background: '#0b1015', trace: '#4ee6a6', grid: '#1d2a33', rgb: [78, 230, 166] };

function hexRgb(hex: string) {
  const value = parseInt(hex.replace('#', '').slice(0, 6), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255] as const;
}

function readPalette() {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  palette.background = read('--inset', palette.background);
  palette.trace = read('--accent', palette.trace);
  palette.grid = read('--plot-grid', palette.grid);
  palette.rgb = palette.trace.startsWith('#') ? hexRgb(palette.trace) : palette.rgb;
}

function grid(ctx: CanvasRenderingContext2D, horizontal: number, vertical: number) {
  const { width, height } = ctx.canvas;
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = palette.grid;
  ctx.beginPath();
  for (let i = 1; i < horizontal; i++) {
    const y = i * height / horizontal;
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  for (let i = 1; i < vertical; i++) {
    const x = i * width / vertical;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();
}

// The terminal tap reports relative FFT power, not normalized dBFS; peaks can exceed 0 dB.
const topDb = 30;
const bottomDb = -100;
const powerLevel = (db: number) => Math.max(0, Math.min(1, (db - bottomDb) / (topDb - bottomDb)));

function drawSpectrum(ctx: CanvasRenderingContext2D, bins: Float32Array) {
  const { width, height } = ctx.canvas;
  grid(ctx, 3, 4);
  ctx.beginPath();
  bins.forEach((db, i) => {
    const x = i * (width - 1) / (bins.length - 1);
    const y = 1 + (1 - powerLevel(db)) * (height - 2);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = palette.trace;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.lineWidth = 1;
}

function pushWaterfall(ctx: CanvasRenderingContext2D, row: ImageData, bins: Float32Array) {
  const { width, height } = ctx.canvas;
  ctx.drawImage(ctx.canvas, 0, 0, width, height - 1, 0, 1, width, height - 1);
  const [r, g, b] = palette.rgb;
  const [r0, g0, b0] = hexRgb(palette.background);
  for (let x = 0; x < width; x++) {
    const level = powerLevel(bins[Math.floor(x * bins.length / width)]);
    const offset = x * 4;
    // Ramp from the plot background to the accent, then toward white at the strongest bins.
    const hot = level ** 3;
    row.data[offset] = r0 + (r - r0) * level + (255 - r) * hot;
    row.data[offset + 1] = g0 + (g - g0) * level + (255 - g) * hot;
    row.data[offset + 2] = b0 + (b - b0) * level + (255 - b) * hot;
    row.data[offset + 3] = 255;
  }
  ctx.putImageData(row, 0, 0);
}

function peak(values: Float32Array) {
  return values.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0.001);
}

function drawConstellation(ctx: CanvasRenderingContext2D, xy: Float32Array) {
  const { width, height } = ctx.canvas;
  grid(ctx, 4, 4);
  const displayWidth = ctx.canvas.clientWidth;
  const displayHeight = ctx.canvas.clientHeight;
  const radius = 0.45 * Math.min(displayWidth, displayHeight) / peak(xy);
  const xScale = radius * width / displayWidth;
  const yScale = radius * height / displayHeight;
  ctx.fillStyle = palette.trace;
  for (let i = 0; i < xy.length; i += 2) {
    ctx.fillRect(width / 2 + xy[i] * xScale, height / 2 - xy[i + 1] * yScale, 2, 2);
  }
}

function drawEye(ctx: CanvasRenderingContext2D, samples: Float32Array, sps: number) {
  const { width, height } = ctx.canvas;
  grid(ctx, 4, 2);
  const span = Math.max(8, 2 * sps);
  const scale = (height / 2 - 1) / peak(samples);
  const density = new Uint16Array(span * height);
  let largest = 1;
  // Match the terminal's eye_accumulate_density: fold the ring window by its
  // two-symbol phase, without interpolating lines across different symbols.
  for (let i = 0; i < samples.length; i++) {
    const row = Math.round(height / 2 - samples[i] * scale);
    const cell = row * span + i % span;
    largest = Math.max(largest, ++density[cell]);
  }
  for (let y = 0; y < height; y++) {
    for (let phase = 0; phase < span; phase++) {
      const count = density[y * span + phase];
      if (!count) continue;
      ctx.fillStyle = `rgba(${palette.rgb.join(',')},${0.18 + 0.82 * Math.sqrt(count / largest)})`;
      ctx.fillRect(Math.round(phase * (width - 1) / (span - 1)), y, 2, 2);
    }
  }
}

export function SignalPlots({ reader, active, theme }: { reader: VisualReader; active: boolean; theme: string }) {
  const spectrum = useRef<HTMLCanvasElement>(null);
  const waterfall = useRef<HTMLCanvasElement>(null);
  const constellation = useRef<HTMLCanvasElement>(null);
  const eye = useRef<HTMLCanvasElement>(null);
  const [rate, setRate] = useState(0);
  const [samplesPerSymbol, setSamplesPerSymbol] = useState(0);

  useEffect(() => {
    const spectrumCtx = spectrum.current?.getContext('2d');
    const waterfallCtx = waterfall.current?.getContext('2d');
    const constellationCtx = constellation.current?.getContext('2d');
    const eyeCtx = eye.current?.getContext('2d');
    readPalette();
    if (!active || !spectrumCtx || !waterfallCtx || !constellationCtx || !eyeCtx) return;
    grid(waterfallCtx, 1, 1);
    const row = waterfallCtx.createImageData(waterfallCtx.canvas.width, 1);
    let animation: number;
    let lastRate = 0;
    let lastSps = 0;
    const tick = () => {
      const frame = reader.read();
      if (frame) {
        if (frame.rate !== lastRate) {
          lastRate = frame.rate;
          setRate(lastRate);
          // Rows from a different frequency span wouldn't share the horizontal scale.
          grid(waterfallCtx, 1, 1);
        }
        if (frame.samplesPerSymbol !== lastSps) {
          lastSps = frame.samplesPerSymbol;
          setSamplesPerSymbol(lastSps);
        }
        if (frame.spectrum.length > 1) {
          drawSpectrum(spectrumCtx, frame.spectrum);
          pushWaterfall(waterfallCtx, row, frame.spectrum);
        }
        if (frame.constellation.some((value) => value !== 0)) drawConstellation(constellationCtx, frame.constellation);
        if (lastSps > 0 && frame.eye.length > 2 * lastSps && frame.eye.some((value) => value !== 0)) {
          drawEye(eyeCtx, frame.eye, lastSps);
        }
      }
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animation);
  }, [reader, active, theme]);

  return (
    <section className="panel" aria-labelledby="signal-plots-title">
      <div className="section-index">06 / I/Q REPLAY</div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="signal-plots-title">Signal plots</h2>
        <span className="pill" data-live={active && rate > 0}>{rate ? (active ? 'Replay running' : 'Last frame') : (active ? 'Waiting for samples' : 'No samples')}</span>
      </div>
      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="grid content-start gap-3">
          <figure>
            <figcaption className="plot-caption"><strong>Spectrum</strong><span>{bottomDb} to +{topDb} dB relative</span></figcaption>
            <canvas ref={spectrum} className="plot" role="img" aria-label="Spectrum" width={576} height={112} />
            <div className="plot-axis" aria-hidden="true"><span>{rate ? `−${rate / 2000} kHz` : '—'}</span><span>Center</span><span>{rate ? `+${rate / 2000} kHz` : '—'}</span></div>
          </figure>
          <figure>
            <figcaption className="plot-caption"><strong>Waterfall</strong><span>Newest at top</span></figcaption>
            <canvas ref={waterfall} className="plot" role="img" aria-label="Waterfall" width={576} height={112} />
          </figure>
        </div>
        <div className="grid content-start grid-cols-2 gap-3 xl:grid-cols-1">
          <figure>
            <figcaption className="plot-caption"><strong>Constellation</strong><span>I / Q</span></figcaption>
            <canvas ref={constellation} className="plot" role="img" aria-label="Constellation" width={320} height={100} />
          </figure>
          <figure>
            <figcaption className="plot-caption"><strong>Eye diagram</strong><span>{samplesPerSymbol ? `${samplesPerSymbol} samples/symbol` : '2 symbols'}</span></figcaption>
            <canvas ref={eye} className="plot" role="img" aria-label="Eye diagram" width={320} height={100} />
          </figure>
        </div>
      </div>
    </section>
  );
}
