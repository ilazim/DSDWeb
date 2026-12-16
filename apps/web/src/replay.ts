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

const usbRetryDelays = [500, 1500, 3000];
interface UsbSession { source: RtlSdrInput; mode: VoiceMode; attempts: number }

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
  const usbSession = useRef<UsbSession>(undefined);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [recording, setRecording] = useState(false);
  const [recordingsRevision, setRecordingsRevision] = useState(0);
  const [captureError, setCaptureError] = useState('');
  const [recorder] = useState(() => createCallRecorder(() => setRecordingsRevision((n) => n + 1), (error) => setCaptureError(String(error)), id));
  const [feed] = useState(() => hostAudio.forReceiver(id));

  useEffect(() => {
    const unregister = registerHostReceiver(id, name, store, engine.command, engine.audio, stop);
    const unsubscribe = engine.subscribe(['call', 'system', 'event', 'status', 'metrics', 'quality', 'positions'], (message) => {
      if (message.type === 'call') {
        recorder.calls(message.slots);
        feed.onCall(message);
      }
      receive(message, store);
      forwardTelemetry(id, message, message.type === 'event' || message.type === 'position'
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
        setHostReceiverState(id, { up: true, recovery: null });
      }
    });
    async function release() {
      const source = liveInput.current;
      liveInput.current = undefined;
      if (source) await source.close();
    }
    const unexit = engine.onExit(({ code, stopped, error }) => {
      recorder.end();
      const current = revision.current;
      const source = liveInput.current;
      const phase = store.getState().phase;
      const session = usbSession.current;
      const retry = !stopped && session?.source === source ? session : undefined;
      if (retry && (phase === 'Recovering RTL-SDR' || retry.source.error)) {
        store.setState({ phase: 'Recovering RTL-SDR' });
        setHostReceiverState(id, { up: false, recovery: 'retrying', resetDecode: true });
      } else {
        if (source) store.setState({ phase: 'Stopping' });
        setHostReceiverState(id, { up: false });
      }
      closing.current = release().then(() => {
        if (current !== revision.current) return;
        setLive(undefined);
        // The decoder can see the closed sample ring before the USB worker's error arrives.
        const inputError = source?.kind === 'rtl-sdr' || source?.kind === 'bridge' ? source.error : undefined;
        if (retry && inputError) {
          recoverUsb(retry, current, inputError);
          return;
        }
        usbSession.current = undefined;
        if (retry && phase === 'Recovering RTL-SDR') {
          setHostReceiverState(id, { recovery: 'failed' });
          store.setState({ phase: 'Failed', error: `RTL-SDR recovery failed: ${error ?? `Decoder exited with code ${code}.`}` });
          return;
        }
        setHostReceiverState(id, { recovery: null });
        if (!stopped && (error || inputError || code !== 0)) {
          store.setState({ phase: 'Failed', error: error ?? inputError ?? `Decoder exited with code ${code}.` });
        } else store.setState({ phase: stopped || source ? 'Stopped' : 'Replay complete' });
      }).catch((failure: unknown) => {
        if (current === revision.current) {
          usbSession.current = undefined;
          setLive(undefined);
          setHostReceiverState(id, { recovery: null });
          store.setState({ phase: 'Failed', error: String(failure) });
        }
      });
    });
    return () => {
      revision.current++;
      cancelUsbRecovery();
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

  function cancelUsbRecovery() {
    clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    usbSession.current = undefined;
  }

  async function decode(input: EngineInput, mode: VoiceMode, current: number) {
    const reader = carriesIq(input) ? createVisualReader() : undefined;
    setVisuals(reader);
    const keys = await selectedSessionKeys().catch(() => undefined);
    if (current !== revision.current) return;
    recorder.begin(Boolean(keys?.length));
    await engine.start({ input, mode, replayRate: 'realtime', visualBuffer: reader?.buffer, visuals: plotsNow.current,
      onPcm: (bytes, format) => { recorder.pcm(bytes, format); feed.onPcm(bytes, format); }, policy: sessionPolicy(), ...(keys ? { keys } : {}) });
  }

  function recoverUsb(session: UsbSession, current: number, error: string) {
    setVisuals(undefined);
    hostAudio.resetInput(id);
    if (session.attempts >= usbRetryDelays.length) {
      usbSession.current = undefined;
      setHostReceiverState(id, { recovery: 'failed' });
      store.setState({ phase: 'Failed', error: `RTL-SDR recovery failed after ${session.attempts} attempts: ${error}` });
      return;
    }
    store.setState({ phase: 'Recovering RTL-SDR', error: '' });
    setHostReceiverState(id, { recovery: 'retrying', resetDecode: true });
    retryTimer.current = setTimeout(() => {
      retryTimer.current = undefined;
      if (current !== revision.current) return;
      void retryUsb(session, current);
    }, usbRetryDelays[session.attempts++]);
  }

  async function retryUsb(session: UsbSession, current: number) {
    startReceiver(store, 'Recovering RTL-SDR');
    let source: RtlSdrInput | undefined;
    try {
      // The previous USB worker has closed. Reopen the same grant with its latest settings.
      source = session.source.reopen();
      session.source = liveInput.current = source;
      await decode(source, session.mode, current);
      if (current === revision.current && liveInput.current === source) setLive(source);
    } catch (error) {
      // Engine exits already release the source and decide whether another retry is warranted.
      if (current !== revision.current || liveInput.current !== source) return;
      liveInput.current = undefined;
      usbSession.current = undefined;
      setVisuals(undefined);
      setHostReceiverState(id, { recovery: 'failed' });
      store.setState({ phase: 'Failed', error: `RTL-SDR recovery failed: ${error}` });
    }
  }

  async function start(read: () => Promise<EngineInput>, mode: VoiceMode, connect?: () => Promise<NonNullable<typeof live>>) {
    const phase = store.getState().phase;
    if (phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping' || phase === 'Recovering RTL-SDR') return;
    const current = ++revision.current;
    startReceiver(store);
    setHostReceiverState(id, { resetDecode: true, up: false, recovery: null });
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
      if (source?.kind === 'rtl-sdr' && source.device.serialNumber) usbSession.current = { source, mode, attempts: 0 };
      await decode(input, mode, current);
    } catch (error) {
      if (current === revision.current && store.getState().phase === 'Starting') {
        const source = liveInput.current;
        liveInput.current = undefined;
        usbSession.current = undefined;
        setLive(undefined);
        await source?.close().catch(() => {});
        if (current !== revision.current) return;
        store.setState({ phase: 'Failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function stop() {
    const current = ++revision.current;
    cancelUsbRecovery();
    store.setState({ phase: 'Stopping', error: '' });
    setHostReceiverState(id, { up: false, recovery: null });
    await engine.stop();
    await closing.current;
    if (current !== revision.current || store.getState().phase === 'Failed') return;
    const source = liveInput.current;
    liveInput.current = undefined;
    setLive(undefined);
    try {
      if (source) {
        closing.current = source.close();
        await closing.current;
      }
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
