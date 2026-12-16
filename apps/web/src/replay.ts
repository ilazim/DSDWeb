// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, createVisualReader, createVisualTap, voiceModes, type EngineInput, type VisualReader, type VoiceMode } from '@dsdweb/engine';
import type { BridgeInput, MicrophoneInput, RtlSdrInput } from '@dsdweb/inputs';
import type { ApiCommand, ApiParams } from '@dsdweb/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { lanePolicy, sessionPolicy, usePolicy } from './follow-policy';
import { selectedSessionKeys } from './keys-store';
import { forwardTelemetry, hostAudio, liveHostService, setHostCommand } from './remote-host';
import { appendLog, grantedFrequencies, LOG_LIMIT, receive, startReceiver, useReceiver } from './receiver-store';
import { createCallRecorder } from './recordings';
import { prepareReceiverLanes, supportsReceiverLanes, type SpanDecodeOptions } from './receiver-lanes';
import { selectedMap, useLists } from './lists-store';
import { channelCsv } from './trunking-lists';

const carriesIq = (input: EngineInput) => input.kind === 'iq' || input.kind === 'rtl-sdr'
  || (input.kind === 'bridge' && input.options.mode === 'rtl-tcp');
const moduleUrl = `${import.meta.env.BASE_URL}engine/dsd-neo.mjs`;

export function useReplay(plots: boolean) {
  const [engine] = useState(() => createEngine({ moduleUrl }));
  const spanSession = useRef<{ abort: AbortController; lanes?: Awaited<ReturnType<typeof prepareReceiverLanes>>; failure?: string }>(undefined);
  const command = useMemo(() => ((name: string, params?: ApiParams) => {
    const span = spanSession.current;
    if (span) {
      if (name === 'trunk_set' || name === 'tg_hold_set' || name === 'skip_slot' || name === 'lockout_slot'
        || name === 'rtl_set_freq' || name === 'all_mutes_toggle') {
        return Promise.reject(new Error('This command is unavailable during simultaneous span decoding.'));
      }
    }
    return (engine.command as (name: string, params?: ApiParams) => ReturnType<ApiCommand>)(name, params);
  }) as ApiCommand, [engine]);

  async function releaseSpan() {
    const span = spanSession.current;
    spanSession.current = undefined;
    if (!span) return;
    // Stop the lane coordinator before aborting startup, so intentional shutdown is not reported as a capture failure.
    const done = span.lanes?.stop();
    span.abort.abort();
    await done;
  }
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
  const [recorder] = useState(() => createCallRecorder(() => setRecordingsRevision((n) => n + 1), (error) => setCaptureError(String(error))));

  useEffect(() => {
    const unsubscribe = engine.subscribe(['call', 'system', 'event', 'status', 'metrics', 'quality', 'positions'], (message) => {
      if (message.type === 'call') {
        if (useReceiver.getState().spanLanes) return;
        recorder.calls(message.slots);
        hostAudio.pushCall(message);
      }
      receive(message);
      forwardTelemetry(message);
    });
    setHostCommand(command);
    const refreshPolicy = () => { spanSession.current?.lanes?.setPolicy(lanePolicy()); };
    const unPolicy = usePolicy.subscribe(refreshPolicy);
    const unLists = useLists.subscribe(refreshPolicy);
    let pending: string[] = [];
    let flush: ReturnType<typeof setTimeout> | undefined;
    const unlog = engine.onLog((line) => {
      pending.push(line);
      if (pending.length > LOG_LIMIT) pending = pending.slice(-LOG_LIMIT);
      flush ??= setTimeout(() => { flush = undefined; const lines = pending; pending = []; appendLog(lines); }, 250);
    });
    const unstatus = engine.onStatus((status) => {
      if (status === 'running') useReceiver.setState({ phase: 'Decoding' });
    });
    async function release() {
      const source = liveInput.current;
      liveInput.current = undefined;
      await Promise.all([releaseSpan(), source?.close()]);
    }
    const unexit = engine.onExit(({ code, stopped, error }) => {
      recorder.end();
      const current = revision.current;
      const source = liveInput.current;
      const inputError = source?.kind === 'rtl-sdr' || source?.kind === 'bridge' ? source.error : undefined;
      const spanError = spanSession.current?.failure;
      if (source) useReceiver.setState({ phase: 'Stopping' });
      closing.current = release().then(() => {
        if (current !== revision.current) return;
        setLive(undefined);
        if (error || inputError || spanError || (!stopped && code !== 0)) {
          useReceiver.setState({ phase: 'Failed', error: error ?? inputError ?? spanError ?? `Decoder exited with code ${code}.` });
        } else useReceiver.setState({ phase: stopped || source ? 'Stopped' : 'Replay complete' });
      }).catch((failure: unknown) => {
        if (current === revision.current) {
          setLive(undefined);
          useReceiver.setState({ phase: 'Failed', error: String(failure) });
        }
      });
    });
    return () => {
      revision.current++;
      setHostCommand(undefined);
      unsubscribe();
      unPolicy();
      unLists();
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
  }, [command, engine, recorder]);

  useEffect(() => {
    if (!visuals) return;
    const tap = createVisualTap(visuals.buffer);
    // The host service limits this to 10 frames a second and sends it only to roles with `live.spectrum`.
    const timer = setInterval(() => {
      const service = liveHostService();
      if (!service?.enabled) return;
      if (!service.clients().length) return;
      const frame = tap.read();
      if (frame && frame.spectrum.length > 1) service.publishSpectrum(frame.spectrum, frame.rate, useReceiver.getState().system?.center_freq_hz);
    }, 50);
    return () => clearInterval(timer);
  }, [visuals]);

  async function start(read: () => Promise<EngineInput>, mode: VoiceMode, connect?: () => Promise<NonNullable<typeof live>>,
    spanOptions?: SpanDecodeOptions) {
    const current = ++revision.current;
    startReceiver();
    setAudioError('');
    setVisuals(undefined);
    if (!globalThis.crossOriginIsolated) {
      useReceiver.setState({ phase: 'Failed', error: 'The decoder needs cross-origin isolation (COOP and COEP headers).' });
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
      if (input.kind === 'bridge' && input.options.mode === 'pcm' && 'requiresIq' in voiceModes[mode]) {
        throw new Error('This decode mode requires an I/Q bridge source.');
      }
      await audioReady;
      if (current !== revision.current) return;
      const reader = carriesIq(input) ? createVisualReader() : undefined;
      setVisuals(reader);
      const keys = await selectedSessionKeys().catch(() => undefined);
      if (current !== revision.current) return;
      const options = { input, mode, replayRate: 'realtime' as const, visualBuffer: reader?.buffer, visuals: plotsNow.current, keys };
      if (spanOptions && source?.kind === 'rtl-sdr' && supportsReceiverLanes(mode)) {
        const { modulation } = spanOptions;
        const span: NonNullable<typeof spanSession.current> = { abort: new AbortController() };
        spanSession.current = span;
        useReceiver.setState({ spanLanes: [] });
        const map = selectedMap();
        const lanes = await prepareReceiverLanes({ radio: source, moduleUrl, signal: span.abort.signal, control: engine,
          keys, modulation, policy: lanePolicy(),
          onEvent: event => {
            if (event.type === 'callEnd') recorder.endCall(event.call.callId);
            if (current !== revision.current) return;
            if (event.type === 'lanes') useReceiver.setState({ spanLanes: event.lanes });
            if (event.type === 'outOfSpan') useReceiver.setState(({ grantedHz }) => ({ outsideSpanHz: event.grant.freqHz,
              grantedHz: grantedFrequencies(grantedHz, event.grant.freqHz) }));
            if (event.type === 'assign') useReceiver.setState(({ grantedHz }) => ({ grantedHz: grantedFrequencies(grantedHz, event.freqHz) }));
          },
          onPcm: (block, call) => {
            if (current !== revision.current) return;
            recorder.taggedPcm(call.callId, { slot: call.slot ?? 0, state: 2, protocol_label: call.protocol,
              tg_id: call.tg, src_id: call.src ?? 0, kind: call.kind === 'private' ? 3 : 2, enc: call.enc ?? undefined }, block.samples);
            if (span.lanes?.audible('priority').includes(call.callId)) engine.playExternalPcm(block.samples);
          },
          onError: (error, lane) => {
            if (current !== revision.current) return;
            if (lane) useReceiver.setState({ laneError: `${lane}: ${error.message}` });
            else { span.failure = error.message; void engine.stop(); }
          },
        });
        if (current !== revision.current) { await lanes.stop(); return; }
        span.lanes = lanes;
        lanes.setPolicy(lanePolicy());
        await engine.start({ ...options, externalAudio: true, modulation, channelMapCsv: map ? channelCsv(map) : undefined });
      } else {
        await engine.start({ ...options,
          onPcm: (bytes, format) => { recorder.pcm(bytes, format); hostAudio.onPcm(bytes, format); }, policy: sessionPolicy() });
      }
    } catch (error) {
      if (current === revision.current && useReceiver.getState().phase === 'Starting') {
        const source = liveInput.current;
        liveInput.current = undefined;
        setLive(undefined);
        await Promise.allSettled([releaseSpan(), source?.close()]);
        if (current !== revision.current) return;
        useReceiver.setState({ phase: 'Failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function stop() {
    const current = ++revision.current;
    useReceiver.setState({ phase: 'Stopping' });
    await Promise.all([engine.stop(), releaseSpan()]);
    await closing.current;
    if (current !== revision.current || useReceiver.getState().phase === 'Failed') return;
    const source = liveInput.current;
    liveInput.current = undefined;
    setLive(undefined);
    try {
      await source?.close();
      if (current === revision.current) useReceiver.setState({ phase: 'Stopped' });
    } catch (error) {
      if (current === revision.current) useReceiver.setState({ phase: 'Failed', error: String(error) });
    }
  }

  return { start, stop, audio: engine.audio, audioError, visuals, live, command,
    recording, recordingsRevision, captureError, setRecording(value: boolean) {
      setCaptureError('');
      recorder.setEnabled(value);
      setRecording(value);
    },
  };
}
