# RTL channelizer

`@dsdweb/channelizer` extracts RF carriers from unsigned, interleaved RTL I/Q. The raw WebUSB
bytes in both RTL rings are **unrotated**, referred to the physical centre returned by
`setCenterFrequency`. If native dsd-neo enables its Fs/4 path, it tunes above its logical centre
and applies a positive quarter-rate rotation during native widening. The channelizer uses
`carrierHz - centerHz` directly and does not apply that rotation. `rateHz` is the applied sample
rate returned by the USB wrapper.

Run `corepack pnpm --filter @dsdweb/channelizer build:kernel` with the pinned emsdk. This produces
`packages/channelizer/dist/channelizer.wasm`, an import-free SIMD WASM module with no dsd-neo or
threads. Both FFT implementations are original project code. The `build:kernel` target runs without
initializing the decoder submodules. The Vitest cases use the same build when emsdk is available.

| Capture rate | FFT | IFFT | Resampling |
| ---: | ---: | ---: | --- |
| 1.024 MS/s | 25,600 | 1,600 | 64 → 48 kHz |
| 1.536 MS/s | 38,400 | 1,200 | Direct 48 kHz |
| 1.920 MS/s | 48,000 | 1,200 | Direct 48 kHz |
| 2.048 MS/s | 51,200 | 1,600 | 64 → 48 kHz |
| 2.400 MS/s | 60,000 | 1,200 | Direct 48 kHz |

One forward FFT covers each 25 ms capture block. The 20 ms hop leaves 5 ms of overlap around the
middle of the block for the symmetric Kaiser FIR and interpolation guards. Each carrier gathers
around its nearest bin, applies the mask at its fractional offset, and corrects the phase against
the epoch sample clock. Nonstandard rates use the nearest supported smooth FFT size and the exact
applied rate for mixing and resampling.

## Worker and rings

On a cross-origin-isolated page, create a fresh `createRawTap()` for each USB session. Call
`rtl.setRawTap(tap)` before attaching the RTL input, then `await createChannelizer({ input: tap })`.
The worker follows the tap's applied `{ rateHz, centerHz, epoch }` metadata automatically; the host
can also set that tuple explicitly with `await channelizer.setSource(source)`. An epoch change
discards old DSP state; choose new assignments with the matching epoch and ignore queued blocks from
old epochs. The host's admission policy should apply the live tuner edge guard and DC exclusion.

`await channelizer.addCarrier(freqHz, generation)` provides a CF32 SAB ring. The first block can
come from the most recent shared FFT (lead-in). Call `ringReader(ring).read(callback)` from exactly
one consumer, and copy the view inside the callback if needed afterwards. Read until empty; use
`reader.wait()` to sleep until a new block or closure. `removeCarrier(freqHz)` closes that lane;
`channelizer.close()` closes all output lanes and terminates the worker.

`samplePos` counts complex samples from the epoch origin at the ring's own rate (48 kHz for all
output rings). Nominal rates produce 960 samples per block; an applied rate that differs from the
nominal rate can vary the block length by a sample, so a fixed-frame consumer must reblock.
Blocks also carry the epoch, assignment generation and discontinuity flag. Writers
drop complete incoming blocks when full; the following successful write marks the gap. The tap and
individual output rings account for their drops independently of the legacy RTL ring. On a gap the
channelizer collects a fresh FFT block before resuming.

Run `corepack pnpm --filter @dsdweb/channelizer test:node` after building the kernel. With the
submodules initialized, run `node packages/channelizer/test/export-p25.mjs` to regenerate
`build/test-results/p25p1_c4fm_vc-channelized.cf32` (48 kHz little-endian interleaved float I/Q) and
its dsd-neo replay sidecar.
