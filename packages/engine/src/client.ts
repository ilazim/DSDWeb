// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiCommand, ApiParams, ApiResponse, ApiTelemetry, ApiTopic, ApiWelcome, RadioKey, TaggedPcmBlock, VoiceCallEvent } from '@dsdweb/shared';
import type { VoiceMode } from './index';
import type { EngineInput, FromWorker, ToWorker } from './worker-messages';
import type { DecodePolicy } from './policy-args';
import { createAudio, type EngineAudio } from './audio';
import { channelsFor, pcmHeader, pcmRate, setPcmVoice, writePcm, type PcmChannels, type PcmRing } from './pcm-ring';
import { openComplexRing, type ComplexRing } from './complex-ring';

export type { EngineInput } from './worker-messages';

export interface StartOptions {
  input: EngineInput;
  mode: VoiceMode;
  /** Override P25 demodulation for a live or replay I/Q decoder. */
  modulation?: 'c4fm' | 'cqpsk';
  replayRate?: 'fast' | 'realtime';
  /** Keys for this worker session, loaded before decoding starts. */
  keys?: readonly RadioKey[];
  /** Follow and encrypted-audio policy for this session. Changing it needs a restart. */
  policy?: DecodePolicy;
  /** I/Q visual snapshot buffer from createVisualReader(). */
  visualBuffer?: SharedArrayBuffer;
  /** Whether the decoder captures visual snapshots from the start. Defaults to true. */
  visuals?: boolean;
  /** Run API queries after welcome/initial subscribe, before the first sample is decoded. */
  beforeDecode?: (command: ApiCommand) => void | Promise<void>;
  /** Optional unmodified stdout PCM tap, independent of playback gain and ring drops. */
  onPcm?: (bytes: Uint8Array, format: { sampleRate: number; channels: PcmChannels }) => void;
  /** Opt in to per-call, pre-mix 8 kHz PCM. */
  onTaggedPcm?: (block: TaggedPcmBlock) => void;
  onVoiceCall?: (event: VoiceCallEvent) => void;
  /** Use this session's audio output for externally scheduled mono PCM instead of decoder stdout. */
  externalAudio?: boolean;
  channelMapCsv?: string;
  p25BandPlanCsv?: string;
  hangtimeSeconds?: number;
}

export interface EngineExit {
  code: number | null;
  stopped: boolean;
  error?: string;
}

export interface EngineClientOptions {
  /** URL of dsd-neo.mjs, deployed alongside dsd-neo.wasm. Relative to the page. */
  moduleUrl: string | URL;
  /** Defaults to dsd-neo-voice.mjs adjacent to moduleUrl. */
  voiceModuleUrl?: string | URL;
  /** Defaults to a dedicated module worker. Injectable for tests and custom bundlers. */
  workerFactory?: () => EngineTransport;
}

export interface EngineTransport {
  postMessage(message: ToWorker): void;
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  terminate(): void;
}

export interface EngineClient {
  readonly audio: EngineAudio;
  /** Available during an active complex-ring session. */
  readonly complexRing: ComplexRing | undefined;
  /** Play mono s16le PCM for a session started with externalAudio. */
  playExternalPcm(samples: Int16Array, missingPcm?: boolean): void;
  /** Tell external playout whether there is an eligible call, including between PCM deliveries. */
  setExternalVoiceActive(active: boolean): void;
  /** Flush the previous assignment and wait for the new generation's decoder state. */
  resetVoice(generation: number, p25Seed?: number): Promise<void>;
  start(options: StartOptions): Promise<ApiWelcome>;
  stop(): Promise<void>;
  /** Starts or stops visual snapshot capture in the running session. */
  setVisuals(enabled: boolean): void;
  command: ApiCommand;
  subscribe<T extends ApiTopic>(topics: readonly T[], handler: (message: ApiTelemetry<T>) => void): () => void;
  onStatus(handler: (status: 'starting' | 'running' | 'stopping' | 'idle') => void): () => void;
  onExit(handler: (exit: EngineExit) => void): () => void;
  onLog(handler: (line: string) => void): () => void;
}

function listeners<T>() {
  const handlers = new Set<(value: T) => void>();
  return {
    add(handler: (value: T) => void) {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
    emit(value: T) {
      for (const handler of [...handlers]) notify(handler, value);
    },
  };
}

function notify<T>(handler: (value: T) => void, value: T) {
  try { handler(value); } catch (error) { queueMicrotask(() => { throw error; }); }
}

const startupTimeout = 30_000;
const commandTimeout = 10_000;
const stopTimeout = 2_000;
const maxLine = 1024 * 1024;
const encoder = new TextEncoder();

interface Session {
  worker: EngineTransport;
  welcome?: ApiWelcome;
  done: Promise<void>;
  finish(exit: EngineExit): void;
  request(name: string, params?: ApiParams): Promise<ApiResponse>;
  sentTopics: Set<ApiTopic>;
  running: boolean;
  stopping: boolean;
  complexRing?: ComplexRing;
  externalAudioRing?: PcmRing;
}

export function createEngine(options: EngineClientOptions): EngineClient {
  const status = listeners<'starting' | 'running' | 'stopping' | 'idle'>();
  const exitEvents = listeners<EngineExit>();
  const log = listeners<string>();
  const subscriptions = new Set<{ topics: Set<ApiTopic>; deliver(message: ApiTelemetry): void }>();
  let active: Session | undefined;
  const { audio, begin: beginAudio } = createAudio(() => active !== undefined);
  let subscriptionRevision = 0;

  async function syncTopics(session: Session) {
    const desired = new Set([...subscriptions].flatMap(({ topics }) => [...topics]));
    const added = [...desired].filter((topic) => !session.sentTopics.has(topic));
    const removed = [...session.sentTopics].filter((topic) => !desired.has(topic));
    session.sentTopics = desired;
    const changes = [];
    if (added.length) changes.push(session.request('subscribe', { topics: added }));
    if (removed.length) changes.push(session.request('unsubscribe', { topics: removed }));
    for (const reply of await Promise.all(changes)) {
      if (!reply.ok) throw new Error(reply.error.message);
    }
  }

  function subscriptionsChanged() {
    subscriptionRevision++;
    const session = active;
    if (session?.running && !session.stopping) {
      void syncTopics(session).catch((error) => session.finish({ code: null, stopped: false, error: String(error) }));
    }
  }

  function start({ beforeDecode, onPcm, onTaggedPcm, onVoiceCall, externalAudio, ...startOptions }: StartOptions): Promise<ApiWelcome> {
    if (active) return Promise.reject(new Error('Engine session is already active'));
    let worker: EngineTransport;
    let moduleUrl: string;
    let audioRing: PcmRing | undefined;
    const pcmFormat = { sampleRate: pcmRate, channels: channelsFor(startOptions.mode) };
    const input = startOptions.input;
    const liveInput = input.kind === 'microphone' || input.kind === 'bridge' || input.kind === 'rtl-sdr' ? input : undefined;
    const workerInput = input.kind === 'microphone' ? { kind: input.kind }
      : input.kind === 'rtl-sdr' ? { kind: input.kind, settings: { ...input.settings } }
      : input.kind === 'bridge' ? { kind: input.kind, options: input.options } : input;
    try {
      moduleUrl = new URL(options.moduleUrl, globalThis.location?.href).href;
      if (input.kind === 'complex-ring') {
        if (startOptions.mode !== 'p25-phase1' && startOptions.mode !== 'p25-phase2' && startOptions.mode !== 'dmr') {
          throw new Error('Complex input requires P25 Phase 1, P25 Phase 2 or DMR');
        }
        moduleUrl = options.voiceModuleUrl ? new URL(options.voiceModuleUrl, globalThis.location?.href ?? moduleUrl).href
          : new URL('dsd-neo-voice.mjs', moduleUrl).href;
      }
      worker = options.workerFactory?.() ?? new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module' });
      try { audioRing = beginAudio(externalAudio ? 1 : channelsFor(startOptions.mode), externalAudio); }
      catch (error) { worker.terminate(); throw error; }
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<ApiWelcome>((resolve, reject) => {
      let done!: () => void;
      let id = 0;
      let pendingText = '';
      const requests = new Map<number, {
        resolve(reply: ApiResponse): void;
        reject(error: Error): void;
        timer: ReturnType<typeof setTimeout>;
      }>();
      const session: Session = {
        worker,
        done: new Promise<void>((resolve) => { done = resolve; }),
        sentTopics: new Set(),
        running: false,
        stopping: false,
        externalAudioRing: externalAudio ? audioRing : undefined,
        finish(exit) {
          if (active !== session) return;
          active = undefined;
          clearTimeout(startupTimer);
          worker.terminate();
          offInputError?.();
          if (inputAttached) liveInput?.detach();
          if (audioRing) Atomics.store(audioRing.header, pcmHeader.ended, 1);
          const error = new Error(exit.error ?? (exit.stopped ? 'Engine stopped' : `Engine exited (${exit.code})`));
          for (const request of requests.values()) {
            clearTimeout(request.timer);
            request.reject(error);
          }
          requests.clear();
          reject(error);
          done();
          status.emit('idle');
          exitEvents.emit(exit);
        },
        request(name, params) {
          return new Promise((resolve, reject) => {
            if (active !== session || !session.welcome) throw new Error('Engine API is not connected');
            const requestId = ++id;
            const line = JSON.stringify({ id: requestId, cmd: name, params });
            if (encoder.encode(line).length > session.welcome.max_line) throw new Error('API request exceeds max_line');
            const timer = setTimeout(() => {
              requests.delete(requestId);
              reject(new Error(`Engine API command timed out: ${name}`));
            }, commandTimeout);
            requests.set(requestId, { resolve, reject, timer });
            try {
              worker.postMessage({ type: 'ndjson', text: `${line}\n` });
            } catch (error) {
              clearTimeout(timer);
              requests.delete(requestId);
              throw error;
            }
          });
        },
      };
      const fail = (error: unknown) => session.finish({ code: null, stopped: session.stopping, error: String(error) });
      const startupTimer = setTimeout(() => fail('Engine startup timed out'), startupTimeout);
      let inputAttached = false;
      let offInputError: (() => void) | undefined;
      active = session;

      async function attachInput(ring: Extract<FromWorker, { type: 'input-ring' }>) {
        if (!liveInput || inputAttached) throw new Error('Unexpected live input ring');
        inputAttached = true;
        const { memory, pointer, rigctlPointer } = ring;
        if (liveInput.kind === 'rtl-sdr') offInputError = liveInput.onError?.(fail);
        if (liveInput.kind === 'microphone') await liveInput.attach({ memory, pointer });
        else await liveInput.attach({ memory, pointer, rigctlPointer }, async (name, value) => {
          const response = await session.request(name, { value });
          if (!response.ok) throw new Error(response.error.message);
        });
        if (active === session) worker.postMessage({ type: 'input-ready' });
      }

      async function begin(welcome: ApiWelcome) {
        session.welcome = welcome;
        await syncTopics(session);
        if (active !== session) return;
        if (startOptions.policy?.muteEncrypted === false) {
          // The toggle starts from the decoder's known default (muted), so one call unmutes.
          const reply = await session.request('all_mutes_toggle');
          if (!reply.ok) throw new Error(reply.error.message);
        }
        await beforeDecode?.(session.request as ApiCommand);
        while (active === session) {
          const revision = subscriptionRevision;
          await syncTopics(session);
          // Subscriptions may have changed while the initial replies were in flight.
          if (revision === subscriptionRevision) break;
        }
        if (active !== session) return;
        worker.postMessage({ type: 'decode' });
        session.running = true;
        clearTimeout(startupTimer);
        resolve(welcome);
        status.emit('running');
      }

      function receive(text: string) {
        pendingText += text;
        let start = 0;
        for (let end = pendingText.indexOf('\n'); end !== -1; end = pendingText.indexOf('\n', start)) {
          if (end - start > maxLine) throw new Error('Engine API response line too long');
          const line = pendingText.slice(start, end).trim();
          start = end + 1;
          if (!line) continue;
          const message = JSON.parse(line);
          if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid engine API message');
          if (message.type === 'welcome') {
            if (session.welcome || message.protocol !== 1 || message.auth_required !== false
                || !Number.isSafeInteger(message.max_line) || message.max_line <= 0) {
              throw new Error('Unsupported engine API handshake');
            }
            void begin(message).catch(fail);
          } else if (typeof message.type === 'string') {
            const topic = message.type === 'position' ? 'positions'
              : message.type === 'result_gap' ? 'result' : message.type;
            for (const subscription of [...subscriptions]) {
              if (active === session && subscription.topics.has(topic)) subscription.deliver(message);
            }
          } else if (typeof message.ok === 'boolean') {
            const request = requests.get(message.id);
            if (!request) continue;
            requests.delete(message.id);
            clearTimeout(request.timer);
            request.resolve(message);
          }
        }
        pendingText = pendingText.slice(start);
        if (pendingText.length > maxLine) throw new Error('Engine API response line too long');
      }

      worker.onmessage = ({ data }) => {
        if (active !== session) return;
        try {
          switch (data.type) {
            case 'input-ring': void attachInput(data).catch(fail); break;
            case 'complex-ring':
              if (input.kind !== 'complex-ring' || session.complexRing) throw new Error('Unexpected complex input ring');
              session.complexRing = { memory: data.memory, pointer: data.pointer };
              worker.postMessage({ type: 'input-ready' });
              break;
            case 'ndjson': receive(data.text); break;
            case 'log': log.emit(data.text); break;
            case 'pcm':
              if (onPcm) notify((bytes) => onPcm(bytes, pcmFormat), data.bytes);
              break;
            case 'tagged-pcm': if (onTaggedPcm) notify(onTaggedPcm, data.block); break;
            case 'voice-call': if (onVoiceCall) notify(onVoiceCall, data.event); break;
            case 'exit': session.finish({ code: data.code, stopped: session.stopping }); break;
            case 'error': fail(data.message); break;
          }
        } catch (error) {
          fail(error);
        }
      };
      worker.onerror = (event) => fail(event.message || 'Engine worker failed');
      worker.onmessageerror = () => fail('Engine worker message could not be decoded');
      status.emit('starting');
      if (active === session) {
        try {
          worker.postMessage({ type: 'start', moduleUrl, ...startOptions, input: workerInput, audioRing: externalAudio ? undefined : audioRing,
            capturePcm: Boolean(onPcm), taggedPcm: Boolean(onTaggedPcm || onVoiceCall) });
        } catch (error) { fail(error); }
      }
    });
  }

  return {
    audio,
    start,
    get complexRing() { return active?.complexRing; },
    playExternalPcm(samples, missingPcm = false) {
      const ring = active?.externalAudioRing;
      if (!ring || !active?.running || active.stopping) return;
      if (missingPcm) Atomics.add(ring.header, pcmHeader.missingPcm, samples.length);
      writePcm(ring, new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    },
    setExternalVoiceActive(voiceActive) {
      if (active?.externalAudioRing) setPcmVoice(active.externalAudioRing, voiceActive);
    },
    async resetVoice(generation, p25Seed) {
      const session = active;
      if (!session?.complexRing || !session.running || session.stopping) throw new Error('Voice engine is not running');
      const ring = openComplexRing(session.complexRing);
      ring.request(generation, p25Seed);
      const deadline = Date.now() + commandTimeout;
      while (ring.generation !== generation) {
        if (active !== session || session.stopping) throw new Error('Voice engine stopped during assignment');
        if (Date.now() >= deadline) throw new Error('Voice assignment timed out');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    },
    setVisuals(enabled) {
      if (active && !active.stopping) active.worker.postMessage({ type: 'visuals', enabled });
    },
    async stop() {
      const session = active;
      if (!session) return;
      if (!session.stopping) {
        session.stopping = true;
        status.emit('stopping');
        if (!session.running) {
          session.finish({ code: null, stopped: true });
        } else {
          const timer = setTimeout(() => session.finish({ code: null, stopped: true }), stopTimeout);
          void session.done.then(() => clearTimeout(timer));
          // Very short files can finish before the quit reply; let their exit arrive first.
          if (session.complexRing) openComplexRing(session.complexRing).close();
          else void session.request('quit').catch(() => {});
        }
      }
      await session.done;
    },
    command: ((name: string, params?: ApiParams) => {
      if (!active || active.stopping) return Promise.reject(new Error('Engine API is not connected'));
      return active.request(name, params);
    }) as ApiCommand,
    subscribe(topics, handler) {
      const subscription = { topics: new Set<ApiTopic>(topics), deliver: (message: ApiTelemetry) => {
        notify(handler, message as Parameters<typeof handler>[0]);
      } };
      subscriptions.add(subscription);
      subscriptionsChanged();
      return () => {
        if (subscriptions.delete(subscription)) subscriptionsChanged();
      };
    },
    onStatus: status.add,
    onExit: exitEvents.add,
    onLog: log.add,
  };
}
