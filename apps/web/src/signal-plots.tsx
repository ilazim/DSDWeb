// SPDX-License-Identifier: GPL-3.0-or-later
import type { VisualReader } from '@dsdweb/engine';
import { useEffect, useRef, useState } from 'react';

// Canvas colors follow the active theme's CSS variables; read again on each theme change.
const palette: { background: string; trace: string; grid: string; warning: string; rgb: readonly [number, number, number] } =
  { background: '#0f161c', trace: '#4ee6a6', grid: '#1e2830', warning: '#f2b544', rgb: [78, 230, 166] };

function hexRgb(hex: string) {
  const value = parseInt(hex.replace('#', '').slice(0, 6), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255] as const;
}

function readPalette() {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  palette.background = read('--field', palette.background);
  palette.trace = read('--accent', palette.trace);
  palette.grid = read('--rule', palette.grid);
  palette.warning = read('--warning', palette.warning);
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

/** Dampen the center FFT bin and its nearest neighbors without changing the source frame. */
export function hideCenterSpike(bins: Float32Array) {
  if (bins.length < 5) return bins;
  const center = Math.floor(bins.length / 2);
  const left = bins[center - 2];
  const right = bins[center + 2];
  const display = bins.slice();
  // A windowed FFT can spread DC into the bins next to the center.
  for (let offset = -1; offset <= 1; offset++) {
    const floor = left + (right - left) * (offset + 2) / 4;
    display[center + offset] = Math.min(bins[center + offset], floor);
  }
  return display;
}

const dcSpikeKey = 'dsdweb.plots.hideDcSpike';
function loadHideDcSpike() {
  try { return localStorage.getItem(dcSpikeKey) === 'on'; } catch { return false; }
}

/** Control- and voice-channel frequencies drawn as dashed markers when they fall inside the span. */
export interface ChannelMarker { hz: number; label: string; kind: 'cc' | 'vc' }

function drawSpectrum(ctx: CanvasRenderingContext2D, bins: Float32Array, rate: number, centerHz: number | undefined, markers: readonly ChannelMarker[]) {
  const { width, height } = ctx.canvas;
  grid(ctx, 3, 4);
  const points = (i: number) => [i * (width - 1) / (bins.length - 1), 1 + (1 - powerLevel(bins[i])) * (height - 2)] as const;
  ctx.beginPath();
  ctx.moveTo(0, height);
  bins.forEach((_, i) => ctx.lineTo(...points(i)));
  ctx.lineTo(width, height);
  ctx.closePath();
  ctx.fillStyle = `rgba(${palette.rgb.join(',')},.12)`;
  ctx.fill();
  ctx.beginPath();
  bins.forEach((_, i) => {
    const [x, y] = points(i);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = palette.trace;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.lineWidth = 1;
  if (!centerHz || !rate) return;
  ctx.font = '11px Cascadia Mono, Consolas, monospace';
  for (const marker of markers) {
    const fraction = (marker.hz - centerHz) / rate + 0.5;
    if (fraction < 0 || fraction > 1) continue;
    const x = Math.round(fraction * (width - 1)) + 0.5;
    const color = marker.kind === 'cc' ? palette.trace : palette.warning;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, 14);
    ctx.lineTo(x, height);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.textAlign = x > width - 130 ? 'right' : 'left';
    ctx.fillText(marker.label, x + (x > width - 130 ? -5 : 5), 11);
    ctx.restore();
  }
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

export interface PlotCanvases {
  spectrum: React.RefObject<HTMLCanvasElement | null>;
  waterfall: React.RefObject<HTMLCanvasElement | null>;
  constellation: React.RefObject<HTMLCanvasElement | null>;
  eye: React.RefObject<HTMLCanvasElement | null>;
}

/** Draws the decoder's visual snapshots into canvases that live in different parts of the layout. */
export function usePlots(reader: VisualReader | undefined, active: boolean, theme: string, visible: boolean,
  centerHz?: number, markers: readonly ChannelMarker[] = []) {
  const [hideDcSpike, setHideDcSpike] = useState(loadHideDcSpike);
  const view = useRef({ centerHz, markers, hideDcSpike });
  view.current = { centerHz, markers, hideDcSpike };
  const spectrum = useRef<HTMLCanvasElement>(null);
  const waterfall = useRef<HTMLCanvasElement>(null);
  const constellation = useRef<HTMLCanvasElement>(null);
  const eye = useRef<HTMLCanvasElement>(null);
  const [rate, setRate] = useState(0);
  const [samplesPerSymbol, setSamplesPerSymbol] = useState(0);
  const lastSpectrum = useRef<{ bins: Float32Array; rate: number } | undefined>(undefined);
  useEffect(() => { lastSpectrum.current = undefined; setRate(0); setSamplesPerSymbol(0); }, [reader]);

  useEffect(() => {
    const spectrumCtx = spectrum.current?.getContext('2d');
    const waterfallCtx = waterfall.current?.getContext('2d');
    const constellationCtx = constellation.current?.getContext('2d');
    const eyeCtx = eye.current?.getContext('2d');
    readPalette();
    if (!visible || !spectrumCtx || !waterfallCtx || !constellationCtx || !eyeCtx) return;
    if (!reader) {
      grid(spectrumCtx, 3, 4);
      grid(waterfallCtx, 1, 1);
      grid(constellationCtx, 4, 4);
      grid(eyeCtx, 4, 2);
      return;
    }
    if (!active) return;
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
          lastSpectrum.current = { bins: frame.spectrum, rate: frame.rate };
          const { centerHz, markers, hideDcSpike } = view.current;
          const display = hideDcSpike ? hideCenterSpike(frame.spectrum) : frame.spectrum;
          drawSpectrum(spectrumCtx, display, frame.rate, centerHz, markers);
          pushWaterfall(waterfallCtx, row, display);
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
  }, [reader, active, theme, visible]);

  useEffect(() => {
    try { localStorage.setItem(dcSpikeKey, hideDcSpike ? 'on' : 'off'); } catch { /* Storage may be disabled. */ }
    const frame = lastSpectrum.current;
    const spectrumCtx = spectrum.current?.getContext('2d');
    const waterfallCtx = waterfall.current?.getContext('2d');
    if (!frame || !spectrumCtx || !waterfallCtx) return;
    const display = hideDcSpike ? hideCenterSpike(frame.bins) : frame.bins;
    drawSpectrum(spectrumCtx, display, frame.rate, view.current.centerHz, view.current.markers);
    // Old rows used the previous setting. Start a clean waterfall with the current frame.
    grid(waterfallCtx, 1, 1);
    pushWaterfall(waterfallCtx, waterfallCtx.createImageData(waterfallCtx.canvas.width, 1), display);
  }, [hideDcSpike]);

  return { canvases: { spectrum, waterfall, constellation, eye } as PlotCanvases, rate, samplesPerSymbol, hideDcSpike, setHideDcSpike };
}

function axisLabels(rate: number, centerHz?: number) {
  const half = rate / 2;
  return [-1, -0.5, 0, 0.5, 1].map((step) => {
    const offset = step * half;
    return centerHz ? ((centerHz + offset) / 1e6).toFixed(3) : step === 0 ? 'Center' : `${offset > 0 ? '+' : '−'}${Math.abs(offset / 1000)} kHz`;
  });
}

/** Spectrum, frequency axis and waterfall across the full center column. */
export function SpectrumPlots({ plots, visible, live, centerHz }: {
  plots: ReturnType<typeof usePlots>; visible: boolean; live: boolean; centerHz?: number;
}) {
  const { canvases, rate, hideDcSpike, setHideDcSpike } = plots;
  if (!visible) return <div className="plot-off">Plots off</div>;
  return (
    <section className="plot-strip" aria-labelledby="signal-plots-title">
      <h2 id="signal-plots-title" className="sr-only">Signal plots</h2>
      <span className="sr-only">{rate ? (live ? 'Replay running' : 'Last frame') : (live ? 'Waiting for samples' : 'No samples')}</span>
      <div className="plot-controls">
        <label className="check" title="Hides a narrow spike at the plot center. Real signals at the center can also be hidden.">
          <input type="checkbox" checked={hideDcSpike} onChange={(event) => setHideDcSpike(event.currentTarget.checked)} />
          Hide DC spike
        </label>
      </div>
      <canvas ref={canvases.spectrum} className="spectrum" role="img" aria-label="Spectrum" width={1024} height={112}
        title={`${bottomDb} to +${topDb} dB relative`} />
      <div className="axis" aria-hidden="true">
        {rate ? axisLabels(rate, centerHz).map((label, i) => <span key={i} style={{ left: `${i * 25}%` }}>{label}</span>)
          : <span style={{ left: 0 }}>No samples</span>}
      </div>
      <canvas ref={canvases.waterfall} className="waterfall" role="img" aria-label="Waterfall" width={1024} height={132} />
    </section>
  );
}

export function ScopePlots({ plots, visible }: { plots: ReturnType<typeof usePlots>; visible: boolean }) {
  const { canvases, samplesPerSymbol } = plots;
  if (!visible) return null;
  return <>
    <div className="head"><h2>Constellation</h2><span className="aside muted">I / Q</span></div>
    <canvas ref={canvases.constellation} className="scope" role="img" aria-label="Constellation" width={212} height={150} />
    <div className="head"><h2>Eye</h2><span className="aside muted">{samplesPerSymbol ? `${samplesPerSymbol} sps` : '2 symbols'}</span></div>
    <canvas ref={canvases.eye} className="scope eye" role="img" aria-label="Eye diagram" width={212} height={84} />
  </>;
}

export interface RemotePlotFrames {
  spectrum?: Float32Array;
  /** A waterfall row sent as its own frame; spectrum frames are also scrolled into the waterfall. */
  waterfall?: Float32Array;
  constellation?: Float32Array;
  eye?: Float32Array;
  samplesPerSymbol?: number;
  spanHz?: number;
  centerHz?: number;
  markers?: readonly ChannelMarker[];
}

export type RemotePlot = 'spectrum' | 'waterfall' | 'constellation' | 'eye';

/**
 * The local plots fed by frames off the unreliable spectrum channel instead of a decoder tap.
 * Each new spectrum frame redraws the line and scrolls one waterfall row, so the history lives
 * only in the canvas; clearing the frames (mode or receiver switch) clears every canvas.
 */
export function RemotePlots({ spectrum, waterfall, constellation, eye, samplesPerSymbol, spanHz, centerHz, markers = [], plot }: RemotePlotFrames & { plot?: RemotePlot }) {
  const spectrumRef = useRef<HTMLCanvasElement>(null);
  const waterfallRef = useRef<HTMLCanvasElement>(null);
  const constellationRef = useRef<HTMLCanvasElement>(null);
  const eyeRef = useRef<HTMLCanvasElement>(null);
  const row = useRef<ImageData | null>(null);
  const view = useRef({ centerHz, markers, spanHz });
  view.current = { centerHz, markers, spanHz };

  const waterfallRow = (ctx: CanvasRenderingContext2D) => {
    if (!row.current || row.current.width !== ctx.canvas.width) row.current = ctx.createImageData(ctx.canvas.width, 1);
    return row.current;
  };

  useEffect(() => {
    const ctx = spectrumRef.current?.getContext('2d');
    const waterfallCtx = waterfallRef.current?.getContext('2d');
    if (!ctx || !waterfallCtx) return;
    readPalette();
    if (!spectrum) {
      grid(ctx, 3, 4);
      grid(waterfallCtx, 1, 1);
      return;
    }
    if (spectrum.length > 1) {
      drawSpectrum(ctx, spectrum, view.current.spanHz ?? 0, view.current.centerHz, view.current.markers);
      pushWaterfall(waterfallCtx, waterfallRow(waterfallCtx), spectrum);
    }
  }, [spectrum]);

  useEffect(() => {
    const ctx = waterfallRef.current?.getContext('2d');
    if (!ctx || !waterfall || waterfall.length <= 1) return;
    readPalette();
    pushWaterfall(ctx, waterfallRow(ctx), waterfall);
  }, [waterfall]);

  useEffect(() => {
    const ctx = constellationRef.current?.getContext('2d');
    if (!ctx) return;
    readPalette();
    if (!constellation) grid(ctx, 4, 4);
    else if (constellation.some((value) => value !== 0)) drawConstellation(ctx, constellation);
  }, [constellation, plot]);

  useEffect(() => {
    const ctx = eyeRef.current?.getContext('2d');
    if (!ctx) return;
    readPalette();
    if (!eye) grid(ctx, 4, 2);
    else if (samplesPerSymbol && samplesPerSymbol > 0 && eye.length > 2 * samplesPerSymbol && eye.some((value) => value !== 0)) {
      drawEye(ctx, eye, samplesPerSymbol);
    }
  }, [eye, samplesPerSymbol, plot]);

  return <>
    <section className="plot-strip" aria-labelledby="remote-signal-plots-title" hidden={plot === 'constellation' || plot === 'eye'}>
      <h2 id="remote-signal-plots-title" className="sr-only">Signal plots</h2>
      <canvas ref={spectrumRef} className="spectrum" role="img" aria-label="Spectrum" width={1024} height={112} hidden={plot === 'waterfall'}
        title={`${bottomDb} to +${topDb} dB relative`} />
      <div className="axis" aria-hidden="true">
        {spanHz ? axisLabels(spanHz, centerHz).map((label, i) => <span key={i} style={{ left: `${i * 25}%` }}>{label}</span>)
          : <span style={{ left: 0 }}>No samples</span>}
      </div>
      <canvas ref={waterfallRef} className="waterfall" role="img" aria-label="Waterfall" width={1024} height={132} hidden={plot === 'spectrum'} />
    </section>
    <div className={plot ? undefined : 'split'} hidden={plot === 'spectrum' || plot === 'waterfall'}>
      <section aria-label="Constellation" hidden={plot === 'eye'}>
        <div className="head"><h2>Constellation</h2><span className="aside muted">I / Q</span></div>
        <canvas ref={constellationRef} className="scope" role="img" aria-label="Constellation" width={212} height={150} />
      </section>
      <section aria-label="Eye" hidden={plot === 'constellation'}>
        <div className="head"><h2>Eye</h2><span className="aside muted">{samplesPerSymbol ? `${samplesPerSymbol} sps` : '2 symbols'}</span></div>
        <canvas ref={eyeRef} className="scope eye" role="img" aria-label="Eye diagram" width={212} height={84} />
      </section>
    </div>
  </>;
}
