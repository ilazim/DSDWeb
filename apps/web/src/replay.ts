// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, createVisualReader, createVisualTap, voiceModes, type EngineInput, type VisualFrame, type VisualReader, type VoiceMode } from '@dsdweb/engine';
import type { BridgeInput, MicrophoneInput, RtlSdrInput } from '@dsdweb/inputs';
import { importGroupListCsv, type ApiCommand, type ApiParams, type TaggedPcmBlock } from '@dsdweb/shared';
import type { CallView, PlaybackMode } from '@dsdweb/trunking';
import { useEffect, useMemo, useRef, useState } from 'react';
import { lanePolicy, sessionPolicy, usePolicy } from './follow-policy';
import { selectedSessionKeys } from './keys-store';
import { defaultReceiverId } from '@dsdweb/remote';
import { forwardTelemetry, hostAudio, liveHostService, refreshHostReceiverControls, registerHostReceiver, setHostReceiverState } from './remote-host';
import { appendLog, grantedFrequencies, LOG_LIMIT, receive, startReceiver, useReceiver, type ReceiverCall, type ReplayState } from './receiver-store';
import { createCallRecorder } from './recordings';
import { prepareReceiverLanes, supportsReceiverLanes, type SpanDecodeOptions } from './receiver-lanes';
import { selectedMap, useLists } from './lists-store';
import { channelCsv, inlineListCsv } from './trunking-lists';
import { createSpanAudio } from './span-audio';

const carriesIq = (input: EngineInput) => input.kind === 'iq' || input.kind === 'rtl-sdr'
  || (input.kind === 'bridge' && input.options.mode === 'rtl-tcp');
const moduleUrl = `${import.meta.env.BASE_URL}engine/dsd-neo.mjs`;
const emptyPlot = new Float32Array(0);

const usbRetryDelays = [500, 1500, 3000];
const spanIncompatibleCommands = new Set(['trunk_set', 'tg_hold_set', 'skip_slot', 'lockout_slot', 'rtl_set_freq', 'manual_tune',
  'all_mutes_toggle', 'rtl_set_ppm', 'rtl_set_auto_ppm']);
interface UsbSession { source: RtlSdrInput; mode: VoiceMode; attempts: number; span?: SpanDecodeOptions }

/** `delivered`: the host actually streams this call's audio (a key is applied and its stream policy allows it). */
function spanCall(call: CallView, delivered = call.decryptable): ReceiverCall {
  return { callId: call.decoderCallId ?? call.callId, slot: call.slot ?? 0, state: 2, protocol_label: call.protocol,
    tg_id: call.tg, src_id: call.src ?? 0, kind: call.kind === 'group' ? 2 : call.kind === 'private' ? 3 : undefined,
    enc: call.enc ?? undefined, emergency: call.emergency,
    ...(call.enc === true && { decryptable: call.decryptable && delivered,
      ...(call.algid !== null && { algid: call.algid }), ...(call.kid !== null && { kid: call.kid }) }) };
}

// The remote host adds these callbacks with tagged audio support. Older hosts still accept whole mixed blocks.
interface TaggedReceiverFeed {
  setTaggedSource(source: Pick<TaggedPcmBlock, 'callId' | 'generation' | 'lane' | 'slot'>
    & Pick<CallView, 'tg' | 'src' | 'enc' | 'kind' | 'priority' | 'decryptable'> & { streamAllowed: boolean; protocolLabel: string }): void;
  onTaggedPcm(block: TaggedPcmBlock): void;
  endTaggedSource(callId: string): void;
  revokeTaggedSource(callId: string): void;
}

function hasTaggedAudio(feed: ReturnType<typeof hostAudio.forReceiver>): feed is typeof feed & TaggedReceiverFeed {
  const tagged = feed as Partial<TaggedReceiverFeed>;
  return typeof tagged.setTaggedSource === 'function' && typeof tagged.onTaggedPcm === 'function'
    && typeof tagged.endTaggedSource === 'function' && typeof tagged.revokeTaggedSource === 'function';
}

export interface RemoteSource {
  kind: 'wav' | 'iq' | 'rtl-sdr';
  read(): Promise<EngineInput>;
  connect?(simultaneous?: boolean): Promise<RtlSdrInput>;
}

export const receiverIdle = (phase: ReplayState) => phase === 'Ready' || phase === 'Stopped' || phase === 'Replay complete' || phase === 'Failed';

export function spanOptions(mode: VoiceMode, enabled: boolean, modulation: 'c4fm' | 'cqpsk'): SpanDecodeOptions | undefined {
  if (!enabled || !supportsReceiverLanes(mode)) return;
  return { modulation: mode === 'p25-phase2' ? 'cqpsk' : mode === 'p25-phase1' ? modulation : undefined };
}

export function useReplay(plots: boolean, id = defaultReceiverId, name = 'Main receiver', store = useReceiver) {
  const [engine] = useState(() => createEngine({ moduleUrl }));
  const spanSession = useRef<{ abort: AbortController; lanes?: Awaited<ReturnType<typeof prepareReceiverLanes>>;
    failure?: string; playout?: ReturnType<typeof setInterval>; spectrum?: { bins: Float32Array; rate: number } }>(undefined);
  const playbackMode = useRef<PlaybackMode>('priority');
  const [selectedPlayback, setSelectedPlayback] = useState<PlaybackMode>('priority');
  const receiverCommand = useMemo(() => ((name: string, params?: ApiParams) => {
    if (spanSession.current && spanIncompatibleCommands.has(name)) {
      return Promise.reject(new Error('This command is unavailable during simultaneous span decoding.'));
    }
    return (engine.command as (name: string, params?: ApiParams) => ReturnType<ApiCommand>)(name, params);
  }) as ApiCommand, [engine]);

  async function releaseSpan() {
    const span = spanSession.current;
    spanSession.current = undefined;
    if (!span) return;
    clearInterval(span.playout);
    // Stop the lane coordinator before aborting startup, so intentional shutdown is not reported as a capture failure.
    const done = span.lanes?.stop();
    span.abort.abort();
    hostAudio.resetInput(id);
    store.setState({ spanLanes: [], calls: [] });
    const frame = { type: 'call', seq: 0, slots: [] };
    forwardTelemetry(id, frame, false);
    await done;
  }
  const plotsNow = useRef(plots);
  useEffect(() => {
    plotsNow.current = plots;
    engine.setVisuals(plots);
    void spanSession.current?.lanes?.setSpectrum(plots).catch(() => {});
  }, [engine, plots]);
  const context = useRef<AudioContext>(null);
  const revision = useRef(0);
  const [audioError, setAudioError] = useState('');
  const [visuals, setVisuals] = useState<VisualReader>();
  const [live, setLive] = useState<MicrophoneInput | RtlSdrInput | BridgeInput>();
  const liveInput = useRef<typeof live>(undefined);
  const [diagnosticRadio, setDiagnosticRadio] = useState<RtlSdrInput>();
  const closing = useRef(Promise.resolve());
  const usbSession = useRef<UsbSession>(undefined);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const armed = useRef<RemoteSource | undefined>(undefined);
  const [mode, setMode] = useState<VoiceMode>('auto');
  const decodeMode = useRef<VoiceMode>('auto');
  const changing = useRef(false);
  const spanEnabled = useRef(false);
  const spanModulation = useRef<'c4fm' | 'cqpsk'>('c4fm');
  const [simultaneous, setSimultaneousState] = useState(false);
  const [modulation, setModulationState] = useState<'c4fm' | 'cqpsk'>('c4fm');
  const listOverrides = useRef(new Map<'import_group_list' | 'import_channel_map', string | null>());
  function currentLanePolicy() {
    const policy = lanePolicy();
    const csv = listOverrides.current.get('import_group_list');
    if (csv === undefined) return policy;
    const list = csv ? importGroupListCsv(csv) : [];
    return { ...policy, list, followListed: usePolicy.getState().followListed && list.length > 0 };
  }
  const [recording, setRecording] = useState(false);
  const [recordingsRevision, setRecordingsRevision] = useState(0);
  const [captureError, setCaptureError] = useState('');
  const [recorder] = useState(() => createCallRecorder(() => setRecordingsRevision((n) => n + 1), (error) => setCaptureError(String(error)), id));
  const [feed] = useState(() => hostAudio.forReceiver(id));

  useEffect(() => {
    const unregister = registerHostReceiver(id, { name, store, audio: engine.audio, control, controls });
    const unsubscribe = engine.subscribe(['call', 'system', 'event', 'status', 'metrics', 'quality', 'positions'], (message) => {
      if (message.type === 'call') {
        if (store.getState().spanLanes) return;
        recorder.calls(message.slots);
        feed.onCall(message);
      }
      receive(message, store);
      const telemetry = message.type === 'call' ? { ...message, slots: store.getState().calls } : message;
      forwardTelemetry(id, telemetry, message.type === 'event' || message.type === 'position'
        || ((message.type === 'system' || message.type === 'status') && message.synctype >= 0));
    });
    const refreshPolicy = () => { spanSession.current?.lanes?.setPolicy(currentLanePolicy()); };
    const unPolicy = usePolicy.subscribe(refreshPolicy);
    const unLists = useLists.subscribe(refreshPolicy);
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
      await Promise.all([releaseSpan(), source?.close()]);
    }
    const unexit = engine.onExit(({ code, stopped, error }) => {
      recorder.end();
      const current = revision.current;
      const source = liveInput.current;
      const spanError = spanSession.current?.failure;
      const phase = store.getState().phase;
      const session = usbSession.current;
      const retry = (!stopped || spanError) && session?.source === source ? session : undefined;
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
          store.setState({ phase: 'Failed', error: `RTL-SDR recovery failed: ${error ?? `Decoder exited with code ${code}.`}` });
          setHostReceiverState(id, { recovery: 'failed' });
          return;
        }
        setHostReceiverState(id, { recovery: null });
        if (spanError || (!stopped && (error || inputError || code !== 0))) {
          store.setState({ phase: 'Failed', error: error ?? inputError ?? spanError ?? `Decoder exited with code ${code}.` });
        } else store.setState({ phase: stopped || source ? 'Stopped' : 'Replay complete' });
        refreshHostReceiverControls(id);
      }).catch((failure: unknown) => {
        if (current === revision.current) {
          usbSession.current = undefined;
          setLive(undefined);
          setHostReceiverState(id, { recovery: null });
          store.setState({ phase: 'Failed', error: String(failure) });
          refreshHostReceiverControls(id);
        }
      });
    });
    return () => {
      revision.current++;
      cancelUsbRecovery();
      armed.current = undefined;
      unregister();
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
  }, [receiverCommand, engine, feed, id, name, recorder, store]);

  useEffect(() => {
    if (!visuals) return;
    const tap = createVisualTap(visuals.buffer);
    let lastSpectrum: Float32Array | undefined;
    // The host service limits this to 10 frames a second and sends it only to roles with `live.spectrum` in full mode;
    // the client scrolls the spectrum rows into its waterfall.
    const timer = setInterval(() => {
      const service = liveHostService();
      if (!service?.enabled) return;
      if (!service.clients().length) return;
      const span = spanSession.current;
      const frame = span ? spanVisualFrame(tap.read(), span.spectrum, lastSpectrum) : tap.read();
      if (span?.spectrum) lastSpectrum = span.spectrum.bins;
      if (frame && (frame.spectrum.length > 1 || frame.constellation.length > 1 || frame.eye.length > 1)) {
        const receiver = store.getState();
        service.publishPlots(frame, receiver.spanCenterHz ?? receiver.system?.center_freq_hz, id);
      }
    }, 50);
    return () => clearInterval(timer);
  }, [visuals, id, store]);

  function cancelUsbRecovery() {
    clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    usbSession.current = undefined;
  }

  async function decode(input: EngineInput, mode: VoiceMode, current: number, check = () => {}, spanOptions?: SpanDecodeOptions) {
    const reader = carriesIq(input) ? createVisualReader() : undefined;
    const keys = await selectedSessionKeys().catch(() => undefined);
    if (current !== revision.current) return;
    check();
    recorder.begin(Boolean(keys?.length));
    const options = { input, mode, replayRate: 'realtime' as const, visualBuffer: reader?.buffer, visuals: plotsNow.current, keys,
      beforeDecode: async (command: ApiCommand) => {
        check();
        for (const [name, csv] of listOverrides.current) await applyList(command, name, csv);
        check();
      } };
    const source = liveInput.current;
    if (spanOptions && input === source && source.kind === 'rtl-sdr' && supportsReceiverLanes(mode)) {
      const { modulation } = spanOptions;
      const span: NonNullable<typeof spanSession.current> = { abort: new AbortController() };
      spanSession.current = span;
      if (reader) {
        let lastSpectrum: Float32Array | undefined;
        setVisuals({ buffer: reader.buffer, read() {
          const frame = spanVisualFrame(reader.read(), span.spectrum, lastSpectrum);
          if (span.spectrum) lastSpectrum = span.spectrum.bins;
          return frame;
        } });
      }
      const tagged = hasTaggedAudio(feed) ? feed : undefined;
      const taggedCallIds = new Map<string, string>();
      let lastCalls = '[]';
      let voiceActive = false;
      function streamAllowed(call: CallView) {
        if (call.stream === false) return false;
        if (!tagged) return call.kind === 'group' && call.enc === false;
        return (call.kind === 'group' || call.kind === 'private')
          && (call.enc === false || (call.enc === true && !usePolicy.getState().muteEncrypted));
      }
      function clearTagged() {
        if (!tagged) return;
        for (const callId of taggedCallIds.values()) tagged.revokeTaggedSource(callId);
        taggedCallIds.clear();
      }
      span.abort.signal.addEventListener('abort', clearTagged, { once: true });
      let legacyContributors: string | undefined;
      const audio = createSpanAudio({ pick: (calls, playback) => span.lanes?.audible(calls, playback) ?? [], output(samples, calls, missingPcm) {
        engine.playExternalPcm(samples, missingPcm);
        // The legacy transport gates an indivisible mixed block. Hand it only known clear group audio
        // with its exact contributors, until listeners can filter tagged sources individually.
        if (tagged) return;
        if (!hostAudio.clients || !calls.length || calls.length > 8 || calls.some(call => !streamAllowed(call))) {
          if (legacyContributors !== undefined) hostAudio.resetInput(id);
          legacyContributors = undefined;
          return;
        }
        const contributors = calls.map(call => `${call.callId}:${call.tg}`).sort().join(',');
        // Do not interpolate across a change in attribution in the legacy resampler.
        if (contributors !== legacyContributors) hostAudio.resetInput(id);
        legacyContributors = contributors;
        feed.onCall({ type: 'call', slots: Array.from({ length: 8 }, (_, slot) => {
          const call = calls[slot];
          return call ? { slot, state: 2, tg_id: call.tg, enc: false, protocol_label: call.protocol } : { slot, state: 3 };
        }) });
        feed.onPcm(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), { sampleRate: 8_000, channels: 1 });
      } });
      store.setState({ spanLanes: [] });
      const map = selectedMap();
      const lanes = await prepareReceiverLanes({ radio: source, moduleUrl, signal: span.abort.signal, control: engine,
        keys, modulation, policy: currentLanePolicy(),
        onCapture: capture => {
          if (current !== revision.current || spanSession.current !== span) return;
          audio.reset();
          span.spectrum = undefined;
          clearTagged();
          legacyContributors = undefined;
          hostAudio.resetInput(id);
          store.setState({ spanCenterHz: capture.centerHz, outsideSpanHz: undefined, laneError: undefined });
        },
        onSpectrum: (bins, source) => {
          if (current === revision.current) span.spectrum = { bins, rate: source.rateHz };
        },
        onEvent: event => {
          if (event.type === 'callEnd') {
            recorder.endCall(event.call.callId);
            const callId = taggedCallIds.get(event.call.callId);
            if (callId) {
              // Explicit policy changes, a capture reset and reassignment revoke already-buffered audio.
              if (event.reason === 'terminator' || event.reason === 'timeout') tagged?.endTaggedSource(callId);
              else tagged?.revokeTaggedSource(callId);
              taggedCallIds.delete(event.call.callId);
            }
          }
          if (current !== revision.current || spanSession.current !== span) return;
          if (event.type === 'callEnd' && event.reason !== 'terminator' && event.reason !== 'timeout') audio.remove(event.call.callId);
          if (event.type === 'lanes') {
            const active = event.lanes.flatMap(lane => lane.calls.filter(call => call.state === 'active'));
            voiceActive = active.some(call => !call.muted);
            engine.setExternalVoiceActive(voiceActive);
            // The tagged host preserves call IDs across carriers and applies its own telemetry policy.
            const slots = tagged ? active.map(call => spanCall(call, streamAllowed(call))) : [];
            const signature = JSON.stringify(slots);
            if (signature !== lastCalls) {
              lastCalls = signature;
              store.setState({ spanLanes: event.lanes, calls: slots });
              const frame = { type: 'call', seq: 0, slots };
              forwardTelemetry(id, frame, slots.length > 0);
            } else store.setState({ spanLanes: event.lanes });
            for (const call of active) {
              const callId = taggedCallIds.get(call.callId);
              if (!callId || streamAllowed(call)) continue;
              tagged?.revokeTaggedSource(callId);
              taggedCallIds.delete(call.callId);
            }
          }
          if (event.type === 'outOfSpan') store.setState(({ grantedHz }) => ({ outsideSpanHz: event.grant.freqHz,
            grantedHz: grantedFrequencies(grantedHz, event.grant.freqHz) }));
          if (event.type === 'blocked' && event.reason === 'missing-seed') store.setState({ laneError: 'Waiting for the control channel’s P25 Phase 2 identity.' });
          if (event.type === 'assign') store.setState(({ grantedHz }) => ({ grantedHz: grantedFrequencies(grantedHz, event.freqHz),
            ...(event.protocol === 'p25p2' && { laneError: undefined }) }));
        },
        onPcm: (block, call) => {
          if (current !== revision.current || spanSession.current !== span) return;
          if (call.record === false) recorder.endCall(call.callId);
          else recorder.taggedPcm(call.callId, spanCall(call), block.samples, block.samplePos);
          if (tagged && hostAudio.clients && streamAllowed(call)) {
            taggedCallIds.set(call.callId, block.callId);
            tagged.setTaggedSource({ callId: block.callId, generation: block.generation, lane: block.lane, slot: block.slot,
              tg: call.tg, src: call.src, enc: call.enc, kind: call.kind, priority: call.priority,
              // The decoder's verdict that a key is applied to the call's frames. Without it the host forwards nothing.
              decryptable: call.decryptable,
              protocolLabel: call.protocol, streamAllowed: true });
            tagged.onTaggedPcm(block);
          }
          audio.offer(block, call);
        },
        onError: (error, lane) => {
          if (current !== revision.current) return;
          if (lane) store.setState({ laneError: `${lane}: ${error.message}` });
          else { span.failure = error.message; void engine.stop(); }
        },
      });
      if (current !== revision.current) { await lanes.stop(); return; }
      span.lanes = lanes;
      lanes.setPolicy(currentLanePolicy());
      await lanes.setSpectrum(plotsNow.current);
      if (current !== revision.current) return;
      await engine.start({ ...options, externalAudio: true, modulation, channelMapCsv: map ? channelCsv(map) : undefined });
      if (spanSession.current === span) {
        engine.setExternalVoiceActive(voiceActive);
        span.playout = setInterval(() => audio.tick(playbackMode.current, voiceActive), 20);
      }
    } else {
      setVisuals(reader);
      await engine.start({ ...options, onPcm: (bytes, format) => { recorder.pcm(bytes, format); feed.onPcm(bytes, format); }, policy: sessionPolicy() });
    }
    return current === revision.current;
  }

  function recoverUsb(session: UsbSession, current: number, error: string) {
    setVisuals(undefined);
    hostAudio.resetInput(id);
    if (session.attempts >= usbRetryDelays.length) {
      usbSession.current = undefined;
      store.setState({ phase: 'Failed', error: `RTL-SDR recovery failed after ${session.attempts} attempts: ${error}` });
      setHostReceiverState(id, { recovery: 'failed' });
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
      setDiagnosticRadio(source);
      await decode(source, session.mode, current, undefined, session.span);
      if (current === revision.current && liveInput.current === source) setLive(source);
    } catch (error) {
      // Engine exits already release the source and decide whether another retry is warranted.
      if (current !== revision.current || liveInput.current !== source) return;
      liveInput.current = undefined;
      usbSession.current = undefined;
      await Promise.allSettled([releaseSpan(), source?.close()]);
      if (current !== revision.current) return;
      setVisuals(undefined);
      store.setState({ phase: 'Failed', error: `RTL-SDR recovery failed: ${error}` });
      setHostReceiverState(id, { recovery: 'failed' });
    }
  }

  function selectMode(value: VoiceMode) {
    decodeMode.current = value;
    setMode(value);
    refreshHostReceiverControls(id);
  }

  function setRemoteSource(source: RemoteSource | undefined) {
    armed.current = source;
    refreshHostReceiverControls(id);
  }

  function setSimultaneous(enabled: boolean) {
    if (changing.current || !receiverIdle(store.getState().phase)) return;
    spanEnabled.current = enabled;
    setSimultaneousState(enabled);
    refreshHostReceiverControls(id);
  }

  function setModulation(value: 'c4fm' | 'cqpsk') {
    spanModulation.current = value;
    setModulationState(value);
  }

  async function applyList(command: ApiCommand, name: 'import_group_list' | 'import_channel_map', csv: string | null) {
    const reply = csv === null ? await command(`${name}_clear`) : await command(name, { csv });
    if (!reply.ok) throw new Error(reply.error.message);
  }

  async function start(read: () => Promise<EngineInput>, mode: VoiceMode, connect?: () => Promise<NonNullable<typeof live>>,
    span?: SpanDecodeOptions, stillAllowed?: () => boolean) {
    const phase = store.getState().phase;
    if (phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping' || phase === 'Recovering RTL-SDR' || (!stillAllowed && changing.current)) return;
    const current = ++revision.current;
    startReceiver(store);
    selectMode(mode);
    setHostReceiverState(id, { input: 'none', resetDecode: true, up: false, recovery: null });
    hostAudio.resetInput(id);
    setAudioError('');
    setVisuals(undefined);
    setDiagnosticRadio(undefined);
    try {
      if (!globalThis.crossOriginIsolated) throw new Error('The decoder needs cross-origin isolation (COOP and COEP headers).');
      const check = () => {
        if (stillAllowed && !stillAllowed()) throw new Error('Remote control is no longer authorized.');
      };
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
      // A remote start has no host gesture. The host mixer gets PCM directly and doesn't need local playback.
      const audioReady = stillAllowed ? undefined : prepareAudio();
      const source = connect ? await connect() : undefined;
      if (current !== revision.current) { await source?.close(); return; }
      liveInput.current = source;
      setLive(source);
      if (source?.kind === 'rtl-sdr') setDiagnosticRadio(source);
      check();
      const input = source ?? await read();
      if (current !== revision.current) return;
      setHostReceiverState(id, { input: input.kind === 'complex-ring' ? 'none' : input.kind });
      if (input.kind === 'bridge' && input.options.mode === 'pcm' && 'requiresIq' in voiceModes[mode]) {
        throw new Error('This decode mode requires an I/Q bridge source.');
      }
      await audioReady;
      if (current !== revision.current) return;
      // An initial remote start must complete its permission checks before it can be recovered locally.
      if (!stillAllowed && source?.kind === 'rtl-sdr' && source.device.serialNumber) usbSession.current = { source, mode, attempts: 0, span };
      const started = await decode(input, mode, current, check, span);
      if (stillAllowed && started && liveInput.current === source && source?.kind === 'rtl-sdr' && source.device.serialNumber) {
        usbSession.current = { source, mode, attempts: 0, span };
      }
      return started;
    } catch (error) {
      if (current === revision.current && store.getState().phase === 'Starting') {
        const source = liveInput.current;
        liveInput.current = undefined;
        usbSession.current = undefined;
        setLive(undefined);
        await Promise.allSettled([releaseSpan(), source?.close()]);
        if (current !== revision.current) return;
        store.setState({ phase: 'Failed', error: error instanceof Error ? error.message : String(error) });
        refreshHostReceiverControls(id);
      }
    }
  }

  async function stop() {
    const current = ++revision.current;
    cancelUsbRecovery();
    store.setState({ phase: 'Stopping', error: '' });
    setHostReceiverState(id, { up: false, recovery: null });
    await Promise.all([engine.stop(), releaseSpan()]);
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
    refreshHostReceiverControls(id);
  }

  function controls() {
    const phase = store.getState().phase;
    const source = liveInput.current;
    const config = armed.current;
    const spans = config?.kind === 'rtl-sdr' && id === defaultReceiverId && supportsReceiverLanes(decodeMode.current);
    const iq = config?.kind === 'iq' || config?.kind === 'rtl-sdr';
    return {
      gainPpm: phase === 'Decoding' && (source?.kind === 'rtl-sdr' || (source?.kind === 'bridge' && source.options.mode === 'rtl-tcp')),
      ...(spanSession.current && { standard: false as const }),
      session: { armed: !!config, busy: changing.current || phase === 'Starting' || phase === 'Stopping' || phase === 'Recovering RTL-SDR',
        idle: !changing.current && receiverIdle(phase), iq, mode: decodeMode.current,
        ...(config && { modes: Object.entries(voiceModes).filter(([, preset]) => iq || !('requiresIq' in preset)).map(([mode]) => mode) }),
        ...(spans && { simultaneous: { enabled: spanEnabled.current, active: phase === 'Decoding' && !!spanSession.current } }),
      },
    };
  }

  async function control(command: string, params: Record<string, unknown> | undefined, stillAllowed: () => boolean) {
    const phase = store.getState().phase;
    const running = phase === 'Decoding';
    const recovering = phase === 'Recovering RTL-SDR';
    if (!stillAllowed()) throw new Error('Remote control is no longer authorized.');
    if (changing.current || phase === 'Starting' || phase === 'Stopping') throw new Error('The receiver is busy.');
    if (command === 'session.set_simultaneous') {
      if (!receiverIdle(phase) || armed.current?.kind !== 'rtl-sdr' || id !== defaultReceiverId || !supportsReceiverLanes(decodeMode.current)
        || typeof params?.enabled !== 'boolean') throw new Error('Simultaneous trunking is unavailable.');
      setSimultaneous(params.enabled);
      return { status: params.enabled ? 'enabled' : 'disabled' };
    }
    if (command === 'session.start' || command === 'session.set_mode' || command === 'quit') {
      const config = armed.current;
      const preset = command === 'session.set_mode' ? params?.mode as VoiceMode : decodeMode.current;
      if (command === 'session.set_mode' && params?.idleOnly === true && !receiverIdle(phase)) throw new Error('The receiver is not idle.');
      if (command === 'quit' ? !running && !recovering : !config || !Object.hasOwn(voiceModes, preset)
        || ('requiresIq' in voiceModes[preset] && config.kind === 'wav') || (command === 'session.start' && (running || recovering))) {
        throw new Error('This session change is unavailable.');
      }
      const canStart = () => stillAllowed() && armed.current === config;
      changing.current = true;
      refreshHostReceiverControls(id);
      try {
        if (running && command === 'session.set_mode' && preset === decodeMode.current) return { status: 'unchanged' };
        const stoppedRevision = revision.current + 1;
        if (running || recovering) await stop();
        if (command === 'quit') return { status: 'stopped' };
        if (!config || !canStart() || ((running || recovering) && (revision.current !== stoppedRevision || store.getState().phase !== 'Stopped'))) {
          throw new Error('The decoder restart was cancelled.');
        }
        if (command === 'session.set_mode' && !running) {
          selectMode(preset);
          return { status: 'configured' };
        }
        const span = id === defaultReceiverId && config.kind === 'rtl-sdr' ? spanOptions(preset, spanEnabled.current, spanModulation.current) : undefined;
        const connect = config.connect;
        if (!await start(config.read, preset, connect && (() => connect(Boolean(span))), span, canStart)) throw new Error('Decoder did not start.');
        return { status: 'started' };
      } finally {
        changing.current = false;
        refreshHostReceiverControls(id);
      }
    }

    if (command === 'import_group_list' || command === 'import_group_list_clear' || command === 'import_channel_map' || command === 'import_channel_map_clear') {
      const group = command.startsWith('import_group_list');
      const name = group ? 'import_group_list' : 'import_channel_map';
      const csv = command.endsWith('_clear') ? null : inlineListCsv(group ? 'groups' : 'channels', params!.csv as string);
      changing.current = true;
      refreshHostReceiverControls(id);
      try {
        const current = revision.current;
        if (running && !(group && spanSession.current)) await applyList(engine.command, name, csv);
        if (!stillAllowed() || revision.current !== current) throw new Error('The list update was interrupted.');
        listOverrides.current.set(name, csv);
        if (group) spanSession.current?.lanes?.setPolicy(currentLanePolicy());
        return { status: running ? 'queued' : 'configured' };
      } finally {
        changing.current = false;
        refreshHostReceiverControls(id);
      }
    }

    if (!running) throw new Error('The decoder is not running.');
    if (spanSession.current && spanIncompatibleCommands.has(command)) throw new Error('This command is unavailable during simultaneous span decoding.');
    if (spanSession.current && command === 'get' && params?.what === 'call') {
      return { what: 'call', data: { type: 'call', seq: 0, slots: store.getState().calls } };
    }
    let engineParams = params;
    const { value, talkgroup } = params ?? {};
    if (command === 'skip_slot' || command === 'lockout_slot') {
      const activeCall = store.getState().calls.find((call) => call.slot === value && call.state === 2 && call.kind === 2 && call.tg_id > 0);
      if (!activeCall || (talkgroup !== undefined && activeCall.tg_id !== talkgroup)) throw new Error('That talkgroup is no longer active in the slot.');
      engineParams = { value };
    }
    if (command === 'rtl_set_gain' || command === 'rtl_set_ppm' || command === 'rtl_set_auto_ppm') {
      const source = liveInput.current;
      if (source?.kind === 'rtl-sdr') {
        if (command === 'rtl_set_gain') await source.setGain(value === 0 ? null : value as number);
        else if (command === 'rtl_set_ppm') await source.setPpm(value as number);
        else await source.setAutoPpm(value === 1);
        return { status: 'applied' };
      }
      if (source?.kind !== 'bridge' || source.options.mode !== 'rtl-tcp') throw new Error('This source has no RTL tuner.');
      if (command === 'rtl_set_gain') {
        source.setGain(value === 0 ? null : value as number);
        return { status: 'sent' };
      }
      if (command === 'rtl_set_ppm') await source.setPpm(value as number);
      else await source.setAutoPpm(value === 1);
      return { status: 'queued' };
    }
    const reply = await receiverCommand(command, engineParams);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply;
  }

  return { start, stop, decode: { mode, setMode: selectMode, setRemoteSource, simultaneous, setSimultaneous, modulation, setModulation },
    audio: engine.audio, audioError, visuals, live, diagnosticRadio, command: receiverCommand,
    spanPlayback: { mode: selectedPlayback, setMode(next: PlaybackMode) { playbackMode.current = next; setSelectedPlayback(next); } },
    spanControls: {
      hold(tg: number | null) { spanSession.current?.lanes?.setPolicy({ hold: tg }); },
      skip(callId: string) { spanSession.current?.lanes?.skip(callId); },
      lockout(tg: number) { spanSession.current?.lanes?.lockout(tg); },
    },
    recording, recordingsRevision, captureError, setRecording(value: boolean) {
      setCaptureError('');
      recorder.setEnabled(value);
      setRecording(value);
    },
  };
}

function spanVisualFrame(frame: VisualFrame | undefined, spectrum: { bins: Float32Array; rate: number } | undefined,
  lastSpectrum: Float32Array | undefined): VisualFrame | undefined {
  if (!frame && (!spectrum || spectrum.bins === lastSpectrum)) return;
  return { spectrum: spectrum && spectrum.bins !== lastSpectrum ? spectrum.bins : emptyPlot,
    rate: spectrum?.rate ?? 0, constellation: frame?.constellation ?? emptyPlot, eye: frame?.eye ?? emptyPlot,
    samplesPerSymbol: frame?.samplesPerSymbol ?? 0 };
}
