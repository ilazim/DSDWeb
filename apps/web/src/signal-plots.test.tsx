// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { VisualFrame, VisualReader } from '@dsdweb/engine';
import { afterEach, expect, it, vi } from 'vitest';
import { hideCenterSpike, ScopePlots, SpectrumPlots, usePlots } from './signal-plots';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('only lowers the central bins and leaves data for other consumers unchanged', () => {
  const bins = Float32Array.of(20, -80, -40, 25, -85, -60, 10);
  expect([...hideCenterSpike(bins)]).toEqual([20, -80, -75, -70, -85, -60, 10]);
  expect([...bins]).toEqual([20, -80, -40, 25, -85, -60, 10]);
  const short = Float32Array.of(1, 2, 3, 4);
  expect(hideCenterSpike(short)).toBe(short);
});

function Harness({ reader, active }: { reader?: VisualReader; active: boolean }) {
  const plots = usePlots(reader, active, 'graphite', true);
  return <>
    <SpectrumPlots plots={plots} visible live={active} />
    <ScopePlots plots={plots} visible />
  </>;
}

function canvasContext(canvas: HTMLCanvasElement) {
  return {
    canvas, fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn<(x: number, y: number) => void>(),
    closePath: vi.fn(), fill: vi.fn(), stroke: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn<(row: ImageData) => void>(),
    createImageData: (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(4 * width * height) }),
  };
}

it('toggles both Monitor plots on a stopped replay and remembers the browser setting', () => {
  const contexts = new Map<string, ReturnType<typeof canvasContext>>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const label = this.getAttribute('aria-label')!;
    const context = contexts.get(label) ?? canvasContext(this);
    contexts.set(label, context);
    return context as unknown as CanvasRenderingContext2D;
  });
  let tick: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});

  const bins = Float32Array.of(-85, -85, 0, 25, 0, -85);
  const frame: VisualFrame = { spectrum: bins, rate: 48_000, constellation: new Float32Array(), eye: new Float32Array(), samplesPerSymbol: 0 };
  const reader: VisualReader = { buffer: new SharedArrayBuffer(0), read: vi.fn<VisualReader['read']>().mockReturnValueOnce(frame) };
  const app = render(<Harness reader={reader} active />);
  const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Hide DC spike' });
  expect(toggle.checked).toBe(false);
  act(() => tick!(0));
  app.rerender(<Harness reader={reader} active={false} />);

  const spectrum = contexts.get('Spectrum')!;
  const waterfall = contexts.get('Waterfall')!;
  const spectrumCenter = () => spectrum.lineTo.mock.calls.filter(([x]) => x === 3 * (spectrum.canvas.width - 1) / 5).at(-1)![1];
  const waterfallCenter = () => waterfall.putImageData.mock.lastCall![0].data[(waterfall.canvas.width / 2) * 4];
  const rawHeight = spectrumCenter();
  const rawColor = waterfallCenter();

  fireEvent.click(toggle);
  expect(toggle.checked).toBe(true);
  expect(spectrumCenter()).toBeGreaterThan(rawHeight);
  expect(waterfallCenter()).toBeLessThan(rawColor);
  fireEvent.click(toggle);
  expect(spectrumCenter()).toBe(rawHeight);
  expect(waterfallCenter()).toBe(rawColor);
  expect(bins[3]).toBe(25);

  fireEvent.click(toggle);
  app.unmount();
  render(<Harness active={false} />);
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Hide DC spike' }).checked).toBe(true);
});
