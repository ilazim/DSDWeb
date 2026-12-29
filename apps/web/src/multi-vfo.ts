// SPDX-License-Identifier: GPL-3.0-or-later
import { closeRing, createChannelizer, createRawTap, type Source } from '@dsdweb/channelizer';
import { createEngine } from '@dsdweb/engine';
import type { RtlSdrInput } from '@dsdweb/inputs';
import { fitsSpan, fixedRtlCenterToleranceHz, fixedRtlMaxHz, fixedRtlMinHz, fixedRtlRateToleranceHz,
  type FixedSpanPlan, type TaggedPcmBlock, type VoiceCallEvent } from '@dsdweb/shared';
import { createVoiceLanes, type VoiceLaneOptions } from './receiver-lanes';

export interface MultiVfoOptions {
  frequencies: readonly number[];
  plan: FixedSpanPlan;
}

export const vfoLaneId = (freqHz: number) => `vfo-${freqHz}`;

export interface VfoView {
  freqHz: number;
  state: 'Starting' | 'Ready' | 'Failed';
  calls: readonly VoiceCallEvent[];
  droppedBlocks?: number;
  error?: string;
}

interface FixedLaneOptions extends Pick<VoiceLaneOptions, 'channelizer' | 'createVoice'>, MultiVfoOptions {
  onCapture(source: Source): void;
  onLanes(lanes: readonly VfoView[]): void;
  onRevoke?(callId: string): void;
  onPcm(block: TaggedPcmBlock, call: VoiceCallEvent): void;
  onFailure(error: Error): void;
}

export function runFixedLanes({ frequencies, plan, channelizer, createVoice, onCapture, onLanes, onRevoke, onPcm, onFailure }: FixedLaneOptions) {
  const rows = new Map<string, VfoView>(frequencies.map(freqHz => [vfoLaneId(freqHz), { freqHz, state: 'Starting', calls: [] }]));
  const publish = () => onLanes([...rows.values()]);
  let stopped: Promise<void> | undefined;
  let closed = false;
  let source: Source | undefined;
  let generation = 0;
  const lanes = createVoiceLanes({ channelizer, createVoice,
    onReady(id) {
      const row = rows.get(id)!;
      rows.set(id, { ...row, state: 'Ready' });
      publish();
    },
    onFailure(id, target, error) {
      const row = rows.get(id)!;
      if (row.state === 'Failed' || target.generation !== generation) return;
      rows.set(id, { ...row, calls: [], state: 'Failed', error: error.message });
      lanes.release(id);
      publish();
    },
    onCall(event) {
      const row = rows.get(event.lane);
      if (!row || row.state === 'Failed') return;
      const previous = row.calls.find(call => call.slot === event.slot);
      if (event.state === 'end' && previous?.callId !== event.callId) return;
      if (event.state !== 'end' && event.enc !== false) onRevoke?.(event.callId);
      const calls = row.calls.filter(call => call.slot !== event.slot);
      if (event.state !== 'end') calls.push(event);
      calls.sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
      rows.set(event.lane, { ...row, calls });
      publish();
    },
    onPcm(block) {
      const call = rows.get(block.lane)?.calls.find(call => call.slot === block.slot && call.callId === block.callId);
      if (call?.enc === false) onPcm(block, call);
    },
  });

  function fail(error: Error) {
    if (closed) return;
    void stop();
    onFailure(error);
  }

  function capture(next: Source) {
    if (closed || (source && source.epoch >= next.epoch)) return;
    const { centerHz, rateHz } = next;
    if (!Number.isFinite(centerHz) || centerHz < fixedRtlMinHz || centerHz > fixedRtlMaxHz
      || !Number.isFinite(rateHz) || Math.abs(rateHz - plan.rateHz) > fixedRtlRateToleranceHz
      || Math.abs(centerHz - plan.tunerHz) > fixedRtlCenterToleranceHz
      || frequencies.some(hz => !fitsSpan(hz, centerHz, rateHz))) {
      fail(new Error(`The RTL-SDR applied ${(centerHz / 1e6).toFixed(6)} MHz at ${(rateHz / 1e6).toFixed(6)} MS/s. This capture does not match the plan or cannot fit every VFO.`));
      return;
    }
    source = next;
    clearTimeout(timeout);
    lanes.setEpoch(next.epoch);
    generation++;
    onCapture(next);
    for (const [id, row] of rows) {
      rows.set(id, { freqHz: row.freqHz, calls: [], state: 'Starting' });
      lanes.assign(id, { freqHz: row.freqHz, protocol: 'dmr', generation, epoch: next.epoch });
    }
    publish();
  }

  const offSource = channelizer.onSource(capture);
  const timeout = setTimeout(() => {
    if (!source) fail(new Error('The RTL-SDR did not deliver a valid capture; reconnect and try again.'));
  }, 15_000);
  const dropTimer = setInterval(() => {
    let changed = false;
    for (const [id, row] of rows) {
      if (row.state !== 'Ready') continue;
      const droppedBlocks = lanes.droppedBlocks(id);
      if (droppedBlocks === (row.droppedBlocks ?? 0)) continue;
      rows.set(id, { ...row, droppedBlocks });
      changed = true;
    }
    if (changed) publish();
  }, 500);
  void channelizer.closed.then(error => fail(error ?? new Error('RTL-SDR capture ended')));
  publish();
  if (channelizer.source) capture(channelizer.source);

  function stop() {
    if (stopped) return stopped;
    closed = true;
    clearTimeout(timeout);
    clearInterval(dropTimer);
    offSource();
    channelizer.close();
    stopped = lanes.stop();
    return stopped;
  }
  return { stop };
}

export async function prepareMultiVfo({ radio, moduleUrl, signal, spectrum, onSpectrum, ...options }:
  Omit<FixedLaneOptions, 'channelizer' | 'createVoice'> & {
    radio: RtlSdrInput; moduleUrl: string; signal: AbortSignal; spectrum: boolean;
    onSpectrum(bins: Float32Array, source: Source): void;
  }) {
  const tap = createRawTap();
  const channelizer = await createChannelizer({ input: tap, signal, onSpectrum });
  try {
    await channelizer.setSpectrum(spectrum);
    signal.throwIfAborted();
    const session = runFixedLanes({ ...options, channelizer, createVoice: () => createEngine({ moduleUrl }) });
    const abort = () => { void session.stop(); closeRing(tap); };
    signal.addEventListener('abort', abort, { once: true });
    const offError = radio.onError(message => {
      if (!signal.aborted) options.onFailure(new Error(message));
    });
    return { start: () => radio.startFixedCapture(tap), setSpectrum: channelizer.setSpectrum, async stop() {
      offError();
      signal.removeEventListener('abort', abort);
      closeRing(tap);
      await session.stop();
    } };
  } catch (error) {
    channelizer.close();
    closeRing(tap);
    throw error;
  }
}
