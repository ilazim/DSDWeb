# Worker API transport

`dsd-neo/src/api/api_server.c` accepts nonblocking TCP connections, starts a thread
per session, and parses complete lines from that session's pending buffer. The
decode observer and result pump append to the session's mutex-protected outbox;
the session thread drains it and retains any unsent tail. The seams are session
creation, byte reads/writes, and waiting for I/O. The command table, NDJSON
parser, subscriptions, result pump, and feed can all stay shared with native.

Two SharedArrayBuffer byte rings would support blocking waits and explicit
backpressure, at the cost of ring capacity, wraparound, and wakeup logic. Direct
wasm exports on the worker would avoid a transport thread, but calling session
code there risks blocking the same worker that services Emscripten's pthread
proxies. This slice keeps the session thread and has it proxy short byte
reads/writes to a bounded mailbox on the Emscripten host worker. The worker
bridges NDJSON to the client with `postMessage`. No TCP listener is opened;
there is one private, tokenless session.

The browser worker starts the CLI on its Emscripten pthread, then holds decoding
at the frontend startup hook until the client acknowledges the welcome and
installs its initial subscriptions. An optional `beforeDecode` hook can run
queries there even for very short files. File replay publishes snapshots at
decoder checkpoints so a file that finishes in under 250 ms of wall time can
still report its calls. The native TCP transport retains its wall-time cadence.

Each start creates a dedicated worker and a fresh wasm module/MEMFS. `stop()`
closes a complex input ring or submits upstream `quit`, with worker termination
as a fallback. Stopping during startup cancels the worker. See [Browser voice
output](AUDIO.md) for playback and raw PCM capture.
Deploy the generated `.mjs` and `.wasm` as static files: Emscripten uses the
module's URL both to load the wasm and to launch its own pthread workers.

Subscribe to `grant` for immediate typed grants while trunk following is off.
The decoder resolves the frequency and slot before publishing; use
`channelMapCsv` or `p25BandPlanCsv` when the received control channel doesn't
provide its own mapping. `grant` is live-only, with no snapshot or backlog.

For a voice lane, serve `dsd-neo-voice.mjs` and `dsd-neo-voice.wasm` alongside
the standard engine. Start with `input: { kind: 'complex-ring', lane }` and a
P25 or DMR mode. Call `await engine.resetVoice(generation, p25Seed)` before
sending blocks; the optional Phase 2 seed packs WACN, SYSID and NAC into a
44-bit number. The mode and optional `modulation` are fixed for that worker.
Pass `engine.complexRing` to the single producer worker and use
`openComplexRing(descriptor).write(block)` there. Each block contains 960
centered CF32 I/Q pairs and its 48 kHz capture sample position. A full ring
drops the incoming block and marks the next accepted block as discontinuous.
