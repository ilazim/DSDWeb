# Browser voice output

The engine worker takes the existing `-o -` path. The Emscripten stdout callback
batches raw signed 16-bit little-endian PCM into 20 ms blocks. That leaves the
native audio code, its routing policy and the low-level stdout/MEMFS options intact.
The supported worker presets produce **8 kHz** digital voice: P25 Phase 1 (`-f1`)
is mono and DMR (`-fs`) is interleaved stereo. The worklet copies mono to both
speakers. DMR's upstream mixer can duplicate one slot to both channels, so these
channels cannot be muted by slot at playback time. Other upstream outputs such
as the analog monitor run at 48 kHz; they are outside these worker presets.
Start a fresh session to change the decode preset and its PCM format.

```ts
const context = new AudioContext(); // Run from a user gesture.
await context.resume();
await engine.audio.attach(context);
engine.audio.volume = 0.5; // 0 to 1
engine.audio.muted = false;
await engine.start({ input: { kind: 'iq', data, sidecar }, mode: 'dmr', replayRate: 'realtime' });
```

The worklet linearly resamples to the context rate. It waits for 900 ms of
decoded PCM (or EOF on short clips) to absorb bursts and brief breaks in voice
output, then emits silence when starved. The shared ring holds just over
eight seconds at 8 kHz; an overrun drops the oldest frames. `engine.audio.stats`
reports frames written and dropped at 8 kHz, and frames played and undersupplied
at the context rate. Initial buffering and silence after the last sample do not
count as underruns. Neither does idle time between calls on a trunked or live
session, when the decoder writes no PCM: an underrun is only starvation inside a
stream, counted when PCM resumes after a break of up to 3 seconds. Longer
silences are treated as idle. `drained` indicates the final PCM has played; decoder exit
can arrive first. Starting again replaces the ring; `detach()` disconnects the
audio nodes without closing the caller's context.

Use realtime I/Q replay for paced playback. WAV input is decoded as fast as
possible, so a long WAV can overrun the playback ring. `start({ ...options,
onPcm(bytes, format) { ... } })` taps the unmodified stdout stream even without
an AudioContext, independently of ring drops, volume and mute. The low-level
`loadEngine` still accepts a custom `stdout` callback and supports the CLI's WAV
output to MEMFS. Per-call file delivery is a later slice.

Use `onTaggedPcm` and `onVoiceCall` to consume attributed voice before stereo
mixing. Each PCM block holds 160 mono samples at 8 kHz and identifies its lane,
assignment generation, call and slot. For a complex ring, `samplePos` is on
the producer's capture clock, expressed in 8 kHz samples. For other inputs it
counts playout samples within the call. The call event carries the decoder's
talkgroup, source and encryption classification. The start precedes the first
tagged frame and the end follows the last. `onPcm` remains the stdout tap.
