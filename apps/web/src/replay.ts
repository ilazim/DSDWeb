// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, createVisualReader, createVisualTap, voiceModes, type EngineInput, type VisualReader, type VoiceMode } from '@dsdweb/engine';
import type { BridgeInput, MicrophoneInput, RtlSdrInput } from '@dsdweb/inputs';
import { useEffect, useRef, useState } from 'react';
import { sessionPolicy } from './follow-policy';
import { selectedSessionKeys } from './keys-store';
import { defaultReceiverId } from '@dsdweb/remote';
import { forwardTelemetry, hostAudio, liveHostService, registerHostReceiver, setHostReceiverState } from './remote-host';
import { appendLog, LOG_LIMIT, receive, startReceiver, useReceiver } from './receiver-store';
import { createCallRecorder } from './recordings';

const carriesIq = (input: EngineInput) => input.kind === 'iq' || input.kind === 'rtl-sdr'
  || (input.kind === 'bridge' && input.options.mode === 'rtl-tcp');

export function useReplay(plots: boolean, id = defaultReceiverId, name = 'Main receiver', store = useReceiver) {
  const [engine] = useState(() => createEngine({ moduleUrl: `${import.meta.env.BASE_URL}engine/dsd-neo.mjs` }));
  const plotsNow = useRef(plots);
  useEffect(() => {
    plotsNow.current = plots;
    engine.setVisuals(plots);
  }, [engine, plots]);
  const context = useRef<AudioContext>(null);
  const revision = useRef(0);
  const [audioError, setAudioError] = useState('');
  const [visuals, setVisuals] = useState<VisualReader>();
  const [live, setLive] = useState<MicrophoneInput | RtlSdrInput | BridgeInput>();
  const liveInput = useRef<typeof live>(undefined);
  const closing = useRef(Promise.resolve());
  const [recording, setRecording] = useState(false);
  const [recordingsRevision, setRecordingsRevision] = useState(0);
  const [captureError, setCaptureError] = useState('');
  const [recorder] = useState(() => createCallRecorder(() => setRecordingsRevision((n) => n + 1), (error) => setCaptureError(String(error)), id));
  const [feed] = useState(() => hostAudio.forReceiver(id));

  useEffect(() => {
    const unregister = registerHostReceiver(id, name, store, engine.command, engine.audio);
    const unsubscribe = engine.subscribe(['call', 'system', 'event', 'status', 'metrics', 'quality', 'positions'], (message) => {
      if (message.type === 'call') {
        recorder.calls(message.slots);
        feed.onCall(message);
      }
      receive(message, store);
      const telemetry = message.type === 'call' ? { ...message, slots: store.getState().calls } : message;
      forwardTelemetry(id, telemetry, message.type === 'event' || message.type === 'position'
        || ((message.type === 'system' || message.type === 'status') && message.synctype >= 0));
    });
    let pending: string[] = [];
    let flush: ReturnType<typeof setTimeout> | undefined;
    const unlog = engine.onLog((line) => {
      pending.push(line);
      if (pending.length > LOG_LIMIT) pending = pending.slice(-LOG_LIMIT);
      flush ??= setTimeout(() => { flush = undefined; const lines = pending; pending = []; appendLog(lines, store); }, 250);
    });
    const unstatus = engine.onStatus((status) => {
      if (status === 'running') {
        store.setState({ phase: 'Decoding' });
        setHostReceiverState(id, { up: true });
      }
    });
    async function release() {
      const source = liveInput.current;
      liveInput.current = undefined;
      if (source) await source.close();
    }
    const unexit = engine.onExit(({ code, stopped, error }) => {
      setHostReceiverState(id, { up: false });
      recorder.end();
      const current = revision.current;
      const source = liveInput.current;
      const inputError = source?.kind === 'rtl-sdr' || source?.kind === 'bridge' ? source.error : undefined;
      if (source) store.setState({ phase: 'Stopping' });
      closing.current = release().then(() => {
        if (current !== revision.current) return;
        setLive(undefined);
        if (error || inputError || (!stopped && code !== 0)) {
          store.setState({ phase: 'Failed', error: error ?? inputError ?? `Decoder exited with code ${code}.` });
        } else store.setState({ phase: stopped || source ? 'Stopped' : 'Replay complete' });
      }).catch((failure: unknown) => {
        if (current === revision.current) {
          setLive(undefined);
          store.setState({ phase: 'Failed', error: String(failure) });
        }
      });
    });
    return () => {
      revision.current++;
      unregister();
      unsubscribe();
      unlog();
      clearTimeout(flush);
      unstatus();
      unexit();
      recorder.end();
      void engine.stop().then(release).catch(() => {});
      engine.audio.detach();
      void context.current?.close();
      context.current = null;
    };
  }, [engine, feed, id, name, recorder, store]);

  useEffect(() => {
    if (!visuals) return;
    const tap = createVisualTap(visuals.buffer);
    // The host service limits this to 10 frames a second and sends it only to roles with `live.spectrum`
    // in full mode; the client scrolls the spectrum rows into its waterfall.
    const timer = setInterval(() => {
      const service = liveHostService();
      if (!service?.enabled) return;
      if (!service.clients().length) return;
      const frame = tap.read();
      if (frame && (frame.spectrum.length > 1 || frame.constellation.length > 1 || frame.eye.length > 1)) {
        service.publishPlots(frame, store.getState().system?.center_freq_hz, id);
      }
    }, 50);
    return () => clearInterval(timer);
  }, [visuals, id, store]);

  async function start(read: () => Promise<EngineInput>, mode: VoiceMode, connect?: () => Promise<NonNullable<typeof live>>) {
    const current = ++revision.current;
    startReceiver(store);
    setHostReceiverState(id, { resetDecode: true, up: false });
    hostAudio.resetInput(id);
    setAudioError('');
    setVisuals(undefined);
    if (!globalThis.crossOriginIsolated) {
      store.setState({ phase: 'Failed', error: 'The decoder needs cross-origin isolation (COOP and COEP headers).' });
      return;
    }
    try {
      async function prepareAudio() {
        try {
          const audioContext = context.current ??= new AudioContext();
          await audioContext.resume();
          if (current !== revision.current) return;
          await engine.audio.attach(audioContext);
        } catch (error) {
          if (current === revision.current) setAudioError(`Audio unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Start both gesture-gated operations before awaiting either (USB consumes activation).
      const audioReady = prepareAudio();
      const source = connect ? await connect() : undefined;
      if (current !== revision.current) { await source?.close(); return; }
      liveInput.current = source;
      setLive(source);
      const input = source ?? await read();
      if (current !== revision.current) return;
      setHostReceiverState(id, { input: input.kind });
      if (input.kind === 'bridge' && input.options.mode === 'pcm' && 'requiresIq' in voiceModes[mode]) {
        throw new Error('This decode mode requires an I/Q bridge source.');
      }
      await audioReady;
      if (current !== revision.current) return;
      const reader = carriesIq(input) ? createVisualReader() : undefined;
      setVisuals(reader);
      const keys = await selectedSessionKeys().catch(() => undefined);
      if (current !== revision.current) return;
      recorder.begin(Boolean(keys?.length));
      await engine.start({ input, mode, replayRate: 'realtime', visualBuffer: reader?.buffer, visuals: plotsNow.current,
        onPcm: (bytes, format) => { recorder.pcm(bytes, format); feed.onPcm(bytes, format); }, policy: sessionPolicy(), ...(keys ? { keys } : {}) });
    } catch (error) {
      if (current === revision.current && store.getState().phase === 'Starting') {
        const source = liveInput.current;
        liveInput.current = undefined;
        setLive(undefined);
        await source?.close().catch(() => {});
        if (current !== revision.current) return;
        store.setState({ phase: 'Failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function stop() {
    const current = ++revision.current;
    store.setState({ phase: 'Stopping' });
    await engine.stop();
    await closing.current;
    if (current !== revision.current || store.getState().phase === 'Failed') return;
    const source = liveInput.current;
    liveInput.current = undefined;
    setLive(undefined);
    try {
      await source?.close();
      if (current === revision.current) store.setState({ phase: 'Stopped' });
    } catch (error) {
      if (current === revision.current) store.setState({ phase: 'Failed', error: String(error) });
    }
  }

  return { start, stop, audio: engine.audio, audioError, visuals, live, command: engine.command,
    recording, recordingsRevision, captureError, setRecording(value: boolean) {
      setCaptureError('');
      recorder.setEnabled(value);
      setRecording(value);
    },
  };
}
