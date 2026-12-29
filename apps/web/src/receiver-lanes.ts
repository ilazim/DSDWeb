// SPDX-License-Identifier: GPL-3.0-or-later
import { closeRing, createChannelizer, createRawTap, type ChannelizerClient, type Source } from '@dsdweb/channelizer';
import { createEngine, type EngineClient, type StartOptions, type VoiceMode } from '@dsdweb/engine';
import type { RtlSdrInput } from '@dsdweb/inputs';
import { fitsSpan, type GrantProtocol, type SystemIdentity, type TaggedPcmBlock, type TypedGrant, type VoiceCallEvent } from '@dsdweb/shared';
import { openComplexRing } from '@dsdweb/shared/complex-ring';
import { resolveEntry, Scheduler, staleGrantMs, type CallView, type PlaybackMode, type Policy, type SchedulerEvent } from '@dsdweb/trunking';

const modes: Partial<Record<GrantProtocol, VoiceMode>> = {
  p25p1: 'p25-phase1', p25p2: 'p25-phase2', dmr: 'dmr',
};

type Target = { freqHz: number; protocol: GrantProtocol; generation: number; epoch: number; seed?: number };
export type LanePipeline = Pick<ChannelizerClient, 'source' | 'onSource' | 'closed' | 'close' | 'connectDecoder' | 'disconnectDecoder'>;
type VoiceEngine = Pick<EngineClient, 'start' | 'stop' | 'complexRing' | 'resetVoice' | 'onExit'>;
type ControlEngine = Pick<EngineClient, 'subscribe' | 'onExit'>;
type DecoderOptions = Pick<StartOptions, 'keys' | 'modulation'>;

export interface VoiceLaneOptions extends DecoderOptions {
  channelizer: LanePipeline;
  createVoice(): VoiceEngine;
}

export interface ReceiverLaneOptions extends VoiceLaneOptions {
  control: ControlEngine;
  policy?: Partial<Policy>;
  onEvent?: (event: SchedulerEvent) => void;
  onPcm?: (block: TaggedPcmBlock, call: CallView) => void;
  onCapture?: (source: Source) => void;
  onError?: (error: Error, lane?: string) => void;
}

export const supportsReceiverLanes = (mode: VoiceMode) => mode === 'p25-phase1' || mode === 'p25-phase2' || mode === 'dmr';

export interface SpanDecodeOptions {
  modulation?: 'c4fm' | 'cqpsk';
}

interface Lane {
  target?: Target;
  connected?: Target;
  decoder?: { engine: VoiceEngine; mode: VoiceMode; forgetExit(): void };
  readDrops?: () => number;
  busy?: Promise<void>;
}

function seedFor(grant: Pick<TypedGrant, 'protocol' | 'site'>, identity: SystemIdentity | undefined) {
  if (grant.protocol !== 'p25p2' || !identity) return;
  const { wacn, sysid, nac } = identity;
  if (!wacn || wacn >= 0xfffff || !sysid || sysid >= 0xfff || !nac || nac >= 0xfff) return;
  const site = `p25:${wacn.toString(16).padStart(5, '0')}:${sysid.toString(16).padStart(3, '0')}:${identity.rfss ?? 0}:${identity.site ?? 0}`;
  if (site.toUpperCase() === grant.site.toUpperCase()) return wacn * 2 ** 24 + sysid * 2 ** 12 + nac;
}

/** Route independent assignments into voice engines, regardless of how a carrier was selected. */
export function createVoiceLanes({ channelizer, createVoice, keys, modulation, onReady, onFailure, onCall, onPcm }: VoiceLaneOptions & {
  onReady(id: string, target: Target): void;
  onFailure(id: string, target: Target, error: Error): void;
  onCall(event: VoiceCallEvent): void;
  onPcm(block: TaggedPcmBlock): void;
}) {
  let epoch: number | undefined;
  let closed = false;
  const lanes = new Map<string, Lane>();
  const retiring = new Map<string, Promise<void>>();

  async function stopDecoder(lane: Lane) {
    const decoder = lane.decoder;
    lane.decoder = undefined;
    lane.readDrops = undefined;
    decoder?.forgetExit();
    await decoder?.engine.stop();
  }

  function reconcile(id: string, lane: Lane) {
    // Each lane serializes its own worker changes. No lane can stall the others.
    if (lane.busy) return;
    lane.busy = (retiring.get(id) ?? Promise.resolve()).then(async () => {
      while (!closed && lanes.get(id) === lane && lane.target !== lane.connected) {
        const target = lane.target;
        try {
          if (lane.connected) {
            lane.connected = undefined;
            await channelizer.disconnectDecoder(id);
          }
          if (!target || lane.target !== target || closed || lanes.get(id) !== lane) continue;
          const mode = modes[target.protocol]!;
          if (lane.decoder && lane.decoder.mode !== mode) await stopDecoder(lane);
          if (lane.target !== target || closed || lanes.get(id) !== lane) continue;
          if (!lane.decoder) {
            const engine = createVoice();
            const forgetExit = engine.onExit(exit => {
              if (lane.decoder?.engine !== engine) return;
              lane.decoder.forgetExit();
              lane.decoder = undefined;
              lane.readDrops = undefined;
              if (lane.target && lane.target.epoch === epoch) {
                onFailure(id, lane.target, new Error(exit.error ?? `Voice decoder exited (${exit.code})`));
              }
            });
            lane.decoder = { engine, mode, forgetExit };
            await engine.start({
              input: { kind: 'complex-ring', lane: id }, mode, keys, visuals: false,
              modulation: target.protocol === 'p25p2' ? 'cqpsk' : target.protocol === 'p25p1' ? modulation : undefined,
              // Tagged PCM is already gated by the native decoder when no usable key exists. Local audio policy is applied downstream.
              policy: { muteEncrypted: false },
              onVoiceCall: event => {
                if (!closed && lane.target?.epoch === epoch && lane.target?.generation === event.generation) onCall(event);
              },
              onTaggedPcm: block => {
                if (!closed && lane.target?.epoch === epoch && lane.target?.generation === block.generation) onPcm(block);
              },
            });
          }
          if (!lane.decoder || lane.target !== target || closed || lanes.get(id) !== lane) continue;
          const { engine } = lane.decoder;
          const ring = engine.complexRing;
          if (!ring) throw new Error('Voice decoder did not expose a complex input ring');
          await engine.resetVoice(target.generation, target.seed);
          if (lane.target !== target || closed || lanes.get(id) !== lane) continue;
          lane.connected = target;
          await channelizer.connectDecoder(id, target.freqHz, target.epoch, target.generation, ring);
          if (!closed && lane.target === target && target.epoch === epoch) onReady(id, target);
        } catch (error) {
          if (closed || lanes.get(id) !== lane) return;
          // A late acknowledgement from an old carrier must not fail its replacement.
          if (target && lane.target === target && target.epoch === epoch) {
            onFailure(id, target, error instanceof Error ? error : new Error(String(error)));
          }
        }
      }
    }).finally(() => { lane.busy = undefined; });
  }

  function release(id: string) {
    const lane = lanes.get(id);
    if (!lane) return;
    lanes.delete(id);
    lane.target = undefined;
    const task = Promise.allSettled([stopDecoder(lane), lane.busy, retiring.get(id)]).then(async () => {
      if (lane.connected && !closed) await channelizer.disconnectDecoder(id);
    }).catch(error => {
      if (!closed && lane.connected) onFailure(id, lane.connected, error instanceof Error ? error : new Error(String(error)));
    });
    retiring.set(id, task);
    void task.then(() => { if (retiring.get(id) === task) retiring.delete(id); });
  }

  return {
    setEpoch(next: number) { epoch = next; },
    assign(id: string, target: Target) {
      if (closed) return;
      let lane = lanes.get(id);
      if (!lane) { lane = {}; lanes.set(id, lane); }
      if (lane.target?.generation === target.generation) return;
      lane.target = target;
      reconcile(id, lane);
    },
    idle(id: string) {
      const lane = lanes.get(id);
      if (!lane?.target) return;
      lane.target = undefined;
      reconcile(id, lane);
    },
    release,
    droppedBlocks(id: string) {
      const lane = lanes.get(id);
      const ring = lane?.decoder?.engine.complexRing;
      if (!ring) return 0;
      lane.readDrops ??= openComplexRing(ring).droppedBlocks;
      return lane.readDrops();
    },
    stop() {
      closed = true;
      for (const id of lanes.keys()) release(id);
      return Promise.all(retiring.values()).then(() => undefined);
    },
  };
}

/** Runs one scheduler for the selected control decoder. Independent lanes start and reset in parallel. */
export function runReceiverLanes({ control, channelizer, createVoice, keys, modulation, policy, onEvent, onPcm, onCapture, onError }: ReceiverLaneOptions) {
  let source: Source | undefined;
  let identity: SystemIdentity | undefined;
  let stopped: Promise<void> | undefined;
  let closed = false;
  const scheduler = new Scheduler({ span: { centerHz: 0, rateHz: 0 }, laneStartupMs: 30_000, policy });
  const lanes = createVoiceLanes({ channelizer, createVoice, keys, modulation,
    onReady: (id, target) => scheduler.laneReady(id, target.generation),
    onFailure: (id, target, error) => { onError?.(error, id); scheduler.laneFailed(id, target.generation); },
    onCall: event => scheduler.voiceEvent(event),
    onPcm: block => {
      const call = scheduler.voicePcm(block);
      if (call) onPcm?.(block, call);
    },
  });
  const skipped = new Map<string, { tg: number; src: number | null; until: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    scheduler.tick(now);
    for (const [key, skip] of skipped) if (skip.until <= now) skipped.delete(key);
  }, 100);

  const grantSlot = (grant: Pick<TypedGrant, 'site' | 'freqHz' | 'slot'>) => `${grant.site}:${grant.freqHz}:${grant.slot}`;
  const unsubscribe = scheduler.subscribe(event => {
    if (event.type === 'assign' && source) {
      lanes.assign(event.lane, { ...event, epoch: source.epoch, seed: seedFor(event, identity) });
    } else if (event.type === 'release') {
      lanes.release(event.lane);
    } else if (event.type === 'lanes') {
      for (const view of event.lanes) if (view.state === 'idle') lanes.idle(view.id);
    }
    onEvent?.(event);
  });

  function setSource(next: Source) {
    if (closed || source?.epoch === next.epoch) return;
    if (source) {
      identity = undefined;
      skipped.clear();
      scheduler.reset();
      scheduler.setSite(null);
    }
    source = next;
    lanes.setEpoch(next.epoch);
    scheduler.setSpan(next);
    onCapture?.(next);
  }
  const unSource = channelizer.onSource(setSource);
  if (channelizer.source) setSource(channelizer.source);

  const unControl = control.subscribe(['grant', 'system'], message => {
    if (closed) return;
    if (message.type === 'system') {
      if (message.synctype >= 0 && message.identity) identity = message.identity;
      return;
    }
    const { grant } = message;
    if (!source || !modes[grant.protocol] || !Number.isFinite(grant.freqHz) || grant.freqHz <= 0
      || Date.now() - grant.atMs > staleGrantMs) return;
    const key = grantSlot(grant);
    const skip = skipped.get(key);
    if (skip) {
      if (skip.until > Date.now() && skip.tg === grant.tg && (skip.src === null || grant.src === null || skip.src === grant.src)) {
        skip.until = Date.now() + staleGrantMs;
        return;
      }
      skipped.delete(key);
    }
    // The voice decoder cannot reliably identify a Phase 2 slot without the active site's seed.
    if (grant.protocol === 'p25p2' && grant.kind !== 'data' && seedFor(grant, identity) === undefined
      && fitsSpan(grant.freqHz, source.centerHz, source.rateHz)) {
      onEvent?.({ type: 'blocked', grant, reason: 'missing-seed' });
      return;
    }
    scheduler.setSite(grant.site);
    scheduler.grant(grant);
  });
  const unExit = control.onExit(() => { void stop(); });
  void channelizer.closed.then(error => {
    if (!closed) { onError?.(error ?? new Error('RTL-SDR capture ended')); void stop(); }
  });

  function stop() {
    if (stopped) return stopped;
    closed = true;
    clearInterval(timer);
    unControl();
    unExit();
    unSource();
    channelizer.close();
    stopped = lanes.stop();
    scheduler.stop();
    unsubscribe();
    return stopped;
  }

  return {
    stop,
    setPolicy: (change: Partial<Policy>) => scheduler.setPolicy(change),
    skip(callId: string) {
      const call = scheduler.calls().find(call => call.callId === callId);
      if (!call || !scheduler.skip(callId)) return;
      const until = Date.now() + staleGrantMs;
      skipped.set(grantSlot(call), { tg: call.tg, src: call.src, until });
    },
    lockout(tg: number) { scheduler.setPolicy({ lockout: [...new Set([...scheduler.currentPolicy.lockout, tg])] }); },
    audible(calls: readonly CallView[], mode: PlaybackMode) {
      const active = new Map(scheduler.activeCalls().map(call => [call.callId, call]));
      // A scheduled frame may trail its native terminator. Its captured identity is still valid, but use
      // any newer live mute/priority decision for calls that are still active.
      const candidates = calls.map(call => {
        const latest = active.get(call.callId);
        const row = latest ? undefined : resolveEntry(scheduler.currentPolicy.list, call.tg);
        const muted = call.muted || latest?.muted || row?.audio === false
          || (scheduler.currentPolicy.muteEncrypted && call.enc === true);
        return { ...call, muted, priority: latest?.priority ?? row?.priority ?? 0,
          stream: latest?.stream === false || row?.stream === false ? false : call.stream };
      });
      const picked = new Set(scheduler.pickAudible(candidates, mode));
      return candidates.filter(call => picked.has(call.callId));
    },
  };
}

/** Install the per-run raw tap on the selected RTL-SDR before starting its control decoder. */
export async function prepareReceiverLanes({ radio, moduleUrl, signal, ...options }: Omit<ReceiverLaneOptions, 'channelizer' | 'createVoice'> & {
  radio: Pick<RtlSdrInput, 'setRawTap'>;
  moduleUrl: string;
  signal: AbortSignal;
  onSpectrum?: (bins: Float32Array, source: Source) => void;
}) {
  const tap = createRawTap();
  const channelizer = await createChannelizer({ input: tap, signal, onSpectrum: options.onSpectrum });
  try {
    signal.throwIfAborted();
    radio.setRawTap(tap);
    const session = runReceiverLanes({ ...options, channelizer, createVoice: () => createEngine({ moduleUrl }) });
    return { ...session, setSpectrum: channelizer.setSpectrum };
  } catch (error) {
    channelizer.close();
    closeRing(tap);
    throw error;
  }
}
