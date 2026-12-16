// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, createVisualReader, createVisualTap, voiceModes, type EngineInput, type VisualReader, type VoiceMode } from '@dsdweb/engine';
import type { BridgeInput, MicrophoneInput, RtlSdrInput } from '@dsdweb/inputs';
import { useEffect, useRef, useState } from 'react';
import { sessionPolicy } from './follow-policy';
import { selectedSessionKeys } from './keys-store';
import { defaultReceiverId } from '@dsdweb/remote';
import type { ApiCommand } from '@dsdweb/shared';
import { forwardTelemetry, hostAudio, liveHostService, refreshHostReceiverControls, registerHostReceiver, setHostReceiverState } from './remote-host';
import { appendLog, LOG_LIMIT, receive, startReceiver, useReceiver } from './receiver-store';
import { createCallRecorder } from './recordings';
import { inlineListCsv } from './trunking-lists';

const carriesIq = (input: EngineInput) => input.kind === 'iq' || input.kind === 'rtl-sdr'
  || (input.kind === 'bridge' && input.options.mode === 'rtl-tcp');

export interface RemoteSource {
  kind: 'wav' | 'iq' | 'rtl-sdr';
  read(): Promise<EngineInput>;
  connect?(): Promise<RtlSdrInput>;
}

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
  const armed = useRef<RemoteSource | undefined>(undefined);
  const [mode, setMode] = useState<VoiceMode>('auto');
  const decodeMode = useRef<VoiceMode>('auto');
  const changing = useRef(false);
  const listOverrides = useRef(new Map<'import_group_list' | 'import_channel_map', string | null>());
  const [recording, setRecording] = useState(false);
  const [recordingsRevision, setRecordingsRevision] = useState(0);
  const [captureError, setCaptureError] = useState('');
  const [recorder] = useState(() => createCallRecorder(() => setRecordingsRevision((n) => n + 1), (error) => setCaptureError(String(error)), id));
  const [feed] = useState(() => hostAudio.forReceiver(id));

  useEffect(() => {
    const unregister = registerHostReceiver(id, { name, store, audio: engine.audio, control, controls });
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
        refreshHostReceiverControls(id);
      }).catch((failure: unknown) => {
        if (current === revision.current) {
          setLive(undefined);
          store.setState({ phase: 'Failed', error: String(failure) });
          refreshHostReceiverControls(id);
        }
      });
    });
    return () => {
      revision.current++;
      armed.current = undefined;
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

  function selectMode(value: VoiceMode) {
    decodeMode.current = value;
    setMode(value);
    refreshHostReceiverControls(id);
  }

  function setRemoteSource(source: RemoteSource | undefined) {
    armed.current = source;
    refreshHostReceiverControls(id);
  }

  async function applyList(command: ApiCommand, name: 'import_group_list' | 'import_channel_map', csv: string | null) {
    const reply = csv === null ? await command(`${name}_clear`) : await command(name, { csv });
    if (!reply.ok) throw new Error(reply.error.message);
  }

  async function start(read: () => Promise<EngineInput>, mode: VoiceMode, connect?: () => Promise<NonNullable<typeof live>>, stillAllowed?: () => boolean) {
    const phase = store.getState().phase;
    if (phase === 'Starting' || phase === 'Decoding' || phase === 'Stopping' || (!stillAllowed && changing.current)) return;
    const current = ++revision.current;
    startReceiver(store);
    selectMode(mode);
    setHostReceiverState(id, { input: 'none', resetDecode: true, up: false });
    hostAudio.resetInput(id);
    setAudioError('');
    setVisuals(undefined);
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
      check();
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
      check();
      recorder.begin(Boolean(keys?.length));
      await engine.start({ input, mode, replayRate: 'realtime', visualBuffer: reader?.buffer, visuals: plotsNow.current,
        onPcm: (bytes, format) => { recorder.pcm(bytes, format); feed.onPcm(bytes, format); }, policy: sessionPolicy(), ...(keys ? { keys } : {}),
        beforeDecode: async (command) => {
          check();
          for (const [name, csv] of listOverrides.current) await applyList(command, name, csv);
          check();
        } });
      return true;
    } catch (error) {
      if (current === revision.current && store.getState().phase === 'Starting') {
        const source = liveInput.current;
        liveInput.current = undefined;
        setLive(undefined);
        await source?.close().catch(() => {});
        if (current !== revision.current) return;
        store.setState({ phase: 'Failed', error: error instanceof Error ? error.message : String(error) });
        refreshHostReceiverControls(id);
      }
    }
  }

  async function stop() {
    const current = ++revision.current;
    store.setState({ phase: 'Stopping' });
    setHostReceiverState(id, { up: false });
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
    refreshHostReceiverControls(id);
  }

  function controls() {
    const phase = store.getState().phase;
    const source = liveInput.current;
    const config = armed.current;
    return {
      gainPpm: phase === 'Decoding' && (source?.kind === 'rtl-sdr' || (source?.kind === 'bridge' && source.options.mode === 'rtl-tcp')),
      session: { armed: !!config, busy: changing.current || phase === 'Starting' || phase === 'Stopping',
        iq: config?.kind === 'iq' || config?.kind === 'rtl-sdr', mode: decodeMode.current },
    };
  }

  async function control(command: string, params: Record<string, unknown> | undefined, stillAllowed: () => boolean) {
    const phase = store.getState().phase;
    const running = phase === 'Decoding';
    if (!stillAllowed()) throw new Error('Remote control is no longer authorized.');
    if (changing.current || phase === 'Starting' || phase === 'Stopping') throw new Error('The receiver is busy.');
    if (command === 'session.start' || command === 'session.set_mode' || command === 'quit') {
      const config = armed.current;
      const preset = command === 'session.set_mode' ? params?.mode as VoiceMode : decodeMode.current;
      if (command === 'quit' ? !running : !config || !Object.hasOwn(voiceModes, preset)
        || ('requiresIq' in voiceModes[preset] && config.kind === 'wav') || (command === 'session.start' && running)) {
        throw new Error('This session change is unavailable.');
      }
      const canStart = () => stillAllowed() && armed.current === config;
      changing.current = true;
      refreshHostReceiverControls(id);
      try {
        if (running && command === 'session.set_mode' && preset === decodeMode.current) return { status: 'unchanged' };
        const stoppedRevision = revision.current + 1;
        if (running) await stop();
        if (command === 'quit') return { status: 'stopped' };
        if (!config || !canStart() || (running && (revision.current !== stoppedRevision || store.getState().phase !== 'Stopped'))) {
          throw new Error('The decoder restart was cancelled.');
        }
      if (command === 'session.set_mode' && !running) {
          selectMode(preset);
          return { status: 'configured' };
        }
        if (!await start(config.read, preset, config.connect, canStart)) throw new Error('Decoder did not start.');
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
        if (running) await applyList(engine.command, name, csv);
        if (!stillAllowed() || revision.current !== current) throw new Error('The list update was interrupted.');
        listOverrides.current.set(name, csv);
        return { status: running ? 'queued' : 'configured' };
      } finally {
        changing.current = false;
        refreshHostReceiverControls(id);
      }
    }

    if (!running) throw new Error('The decoder is not running.');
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
    const reply = await engine.command(command, engineParams);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply;
  }

  return { start, stop, decode: { mode, setMode: selectMode, setRemoteSource }, audio: engine.audio, audioError, visuals, live, command: engine.command,
    recording, recordingsRevision, captureError, setRecording(value: boolean) {
      setCaptureError('');
      recorder.setEnabled(value);
      setRecording(value);
    },
  };
}
