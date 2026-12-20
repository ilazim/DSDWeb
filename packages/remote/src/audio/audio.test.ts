// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest';
import type { TaggedPcmBlock } from '@dsdweb/shared';
import { builtinRoles, type Role } from '../permissions';
import type { ReceivePreferences } from '../protocol';
import { CallTracker, clampDelayMs, compileGate, DelayLine, type CallInfo } from './gate';
import { ClientMix } from './mix';
import { HostAudio, type AudioClient, type TaggedAudioSource } from './host-audio';
import { Resampler } from './resample';
import { frameSamples, type TrackSink } from './sink';

const call = (tg: number, extra: Partial<CallInfo> = {}): CallInfo => ({ slot: 0, tg_id: tg, enc: false, kind: 'group', ...extra });
const role = (extra: Partial<Role> & Pick<Role, 'permissions'>): Role => ({ name: 'Test', ...extra });
const listen = ['audio.listen'] as const;

describe('gating rules', () => {
  test('no audio.listen means nothing passes, whatever else the role has', () => {
    for (const r of [builtinRoles.monitor, role({ permissions: ['audio.talkgroups', 'audio.decrypted'], talkgroups: [1] }), undefined]) {
      expect(compileGate(r)([call(1)]).pass).toBe(false);
    }
  });

  test('a listener without a limit hears every talkgroup', () => {
    const gate = compileGate(builtinRoles.listener);
    expect(gate([call(1)]).pass).toBe(true);
    expect(gate([call(0xffffff)]).pass).toBe(true);
  });

  test('audio.talkgroups passes only the listed talkgroups, and nothing without a list', () => {
    const limited = compileGate(role({ permissions: [...listen, 'audio.talkgroups'], talkgroups: [100, 200] }));
    expect(limited([call(100)]).pass).toBe(true);
    expect(limited([call(200)]).pass).toBe(true);
    expect(limited([call(300)]).pass).toBe(false);
    expect(compileGate(role({ permissions: [...listen, 'audio.talkgroups'] }))([call(100)]).pass).toBe(false);
    expect(compileGate(builtinRoles.feed)([call(100)]).pass).toBe(false);
  });

  test('one disallowed call in the block silences it, because DMR slots share the channels', () => {
    const gate = compileGate(role({ permissions: [...listen, 'audio.talkgroups'], talkgroups: [100] }));
    expect(gate([call(100, { slot: 0 }), call(100, { slot: 1 })]).pass).toBe(true);
    expect(gate([call(100, { slot: 0 }), call(300, { slot: 1 })]).pass).toBe(false);
  });

  test('encrypted calls pass only with audio.decrypted', () => {
    expect(compileGate(builtinRoles.listener)([call(1, { enc: true })]).pass).toBe(false);
    expect(compileGate(builtinRoles.owner)([call(1, { enc: true })]).pass).toBe(false);
    expect(compileGate(role({ permissions: [...listen, 'audio.decrypted'] }))([call(1, { enc: true })]).pass).toBe(true);
    // audio.decrypted does not widen a talkgroup limit.
    expect(compileGate(role({ permissions: [...listen, 'audio.talkgroups', 'audio.decrypted'], talkgroups: [2] }))([call(1, { enc: true })]).pass).toBe(false);
  });

  test('muted talkgroups are silent even inside the limit', () => {
    const gate = compileGate(role({ permissions: [...listen], mutedTalkgroups: [5] }));
    expect(gate([call(5)]).pass).toBe(false);
    expect(gate([call(6)]).pass).toBe(true);
  });

  test('audio with no known call is not passed', () => {
    expect(compileGate(builtinRoles.listener)([]).pass).toBe(false);
  });

  test('the delay is clamped to 0 to 120 s and bad values mean none', () => {
    expect(clampDelayMs(undefined)).toBe(0);
    expect(clampDelayMs(-5)).toBe(0);
    expect(clampDelayMs(Number.NaN)).toBe(0);
    expect(clampDelayMs(30)).toBe(30_000);
    expect(clampDelayMs(3600)).toBe(120_000);
  });
});

describe('call tracker', () => {
  const frame = (...slots: Record<string, unknown>[]) => ({ type: 'call', slots });
  test('follows the active call per slot and holds an ended one briefly for trailing audio', () => {
    const tracker = new CallTracker(500);
    tracker.update(frame({ slot: 0, state: 2, tg_id: 7, kind: 2, enc: false, tg_text: 'Dispatch' }), 0);
    expect(tracker.current(10)).toEqual([call(7, { tg_text: 'Dispatch' })]);
    tracker.update(frame({ slot: 0, state: 3, tg_id: 7 }), 100);
    expect(tracker.current(300)).toHaveLength(1);
    expect(tracker.current(700)).toEqual([]);
  });

  test('takes encryption from the decoder and ignores malformed slots', () => {
    const tracker = new CallTracker();
    tracker.update(frame({ slot: 0, state: 2, tg_id: 1, enc: true }, { slot: 99, state: 2, tg_id: 2 }, { slot: 1, state: 2, tg_id: -1 }, null as never), 0);
    expect(tracker.current(0)).toEqual([call(1, { enc: true, kind: 'other' }), call(-1, { slot: 1, enc: null, kind: 'other' })]);
  });

  test('an idle slot never labels audio', () => {
    const tracker = new CallTracker();
    tracker.update(frame({ slot: 0, state: 1, tg_id: 9 }), 0);
    expect(tracker.current(0)).toEqual([]);
  });
});

describe('delay line bounds', () => {
  test('releases nothing before the delay and everything after', () => {
    const line = new DelayLine<number>(1000);
    line.push(1, 0, 20);
    line.push(2, 20, 20);
    expect(line.release(999)).toEqual([]);
    expect(line.release(1000)).toEqual([1]);
    expect(line.release(1020)).toEqual([2]);
    expect(line.size).toBe(0);
  });

  test('queued audio never exceeds the delay plus the slack, oldest dropped first', () => {
    const line = new DelayLine<number>(1000, { slackMs: 100 });
    for (let i = 0; i < 1000; i++) line.push(i, i * 20, 20);
    expect(line.queuedMs).toBeLessThanOrEqual(1100);
    expect(line.size).toBeLessThanOrEqual(55);
    expect(line.overflowed).toBe(1000 - line.size);
    expect(line.release(1000 * 20 + 1000).at(-1)).toBe(999);
  });

  test('120 s of audio stays bounded and the item count is capped', () => {
    const line = new DelayLine<number>(120_000, { slackMs: 0, maxItems: 100 });
    for (let i = 0; i < 10_000; i++) line.push(i, i * 20, 20);
    expect(line.size).toBe(100);
  });

  test('the source-reference budget drops the oldest ticks and accounts for partial revocations', () => {
    const line = new DelayLine<number[]>(1000, { maxWeight: 3 });
    line.push([1, 2], 0, 20, 2);
    line.push([3, 4], 20, 20, 2);
    expect(line.overflowed).toBe(1);
    line.discard((sources) => { sources.pop(); return false; }, (sources) => sources.length);
    line.push([5, 6], 40, 20, 2);
    expect(line.release(1050)).toEqual([[3], [5, 6]]);
  });

  test('a delay beyond the maximum is clamped', () => {
    expect(new DelayLine(10 * 3600_000).delayMs).toBe(120_000);
    expect(new DelayLine(-1).delayMs).toBe(0);
  });

  test('shortening the delay skips frames that are far overdue instead of flooding', () => {
    const line = new DelayLine<number>(60_000, { maxLateMs: 1000 });
    for (let i = 0; i < 100; i++) line.push(i, i * 20, 20);
    line.setDelay(0);
    expect(line.release(60_000)).toEqual([]);
    expect(line.skipped).toBe(100);
  });
});

const fakeSink = () => {
  const writes: { frame: Float32Array; at: number }[] = [];
  const sink: TrackSink = { track: {} as MediaStreamTrack, write: (frame, at) => { writes.push({ frame, at }); return true; }, close: () => undefined };
  return { sink, writes };
};
const tone = () => Float32Array.from({ length: frameSamples }, () => 0.5);
const peak = (frame: Float32Array) => frame.reduce((max, value) => Math.max(max, Math.abs(value)), 0);

function mixFor(r: Role) {
  const { sink, writes } = fakeSink();
  const tracks: (MediaStreamTrack | undefined)[] = [];
  const audible: { delayMs: number; tgs: number[] }[] = [];
  const mix = new ClientMix({
    createSink: () => sink, onTrack: (track) => tracks.push(track),
    onAudible: (delayMs, calls) => audible.push({ delayMs, tgs: calls.map((c) => c.tg_id) }),
  });
  mix.setRole(r);
  return { mix, writes, tracks, audible };
}

describe('per-client mix', () => {
  test('no track and no audio for a role without audio.listen', () => {
    const { mix, tracks } = mixFor(builtinRoles.monitor);
    expect(tracks).toEqual([]);
    mix.offer(tone(), [call(1)], 0);
    mix.tick(100);
    expect(mix.hasTrack).toBe(false);
  });

  test('passes an allowed call and writes silence for a disallowed one, keeping the stream continuous', () => {
    const { mix, writes } = mixFor(role({ permissions: [...listen, 'audio.talkgroups'], talkgroups: [100] }));
    mix.tick(0);
    mix.offer(tone(), [call(100)], 0);
    mix.offer(tone(), [call(999)], 0);
    mix.tick(60);
    const loud = writes.filter(({ frame }) => peak(frame) > 0);
    expect(loud).toHaveLength(1);
    expect(mix.stats.gated).toBe(1);
    expect(writes.length).toBeGreaterThanOrEqual(3);
  });

  test('applies the listener delay and reports the audible call with it', () => {
    const { mix, writes, audible } = mixFor(role({ permissions: [...listen], delaySeconds: 30 }));
    mix.tick(0);
    mix.offer(tone(), [call(42, { tg_text: 'Fire' })], 0);
    mix.tick(29_000);
    expect(writes.every(({ frame }) => peak(frame) === 0)).toBe(true);
    expect(audible).toEqual([]);
    mix.tick(30_100);
    expect(writes.some(({ frame }) => peak(frame) > 0)).toBe(true);
    expect(audible[0]).toEqual({ delayMs: 30_000, tgs: [42] });
  });

  test('a role change to a narrower limit also silences audio that is already queued', () => {
    const { mix, writes } = mixFor(role({ permissions: [...listen], delaySeconds: 10 }));
    mix.tick(0);
    mix.offer(tone(), [call(100)], 0);
    mix.setRole(role({ permissions: [...listen, 'audio.talkgroups'], talkgroups: [5], delaySeconds: 10 }));
    mix.tick(10_100);
    expect(writes.every(({ frame }) => peak(frame) === 0)).toBe(true);
  });

  test('tightening a role drops already-ready audio and clears the audible label immediately', () => {
    const { mix, writes, audible } = mixFor(builtinRoles.listener);
    mix.tick(0);
    mix.offer(tone(), [call(100)], 1);
    mix.offer(tone(), [call(100)], 1);
    mix.offer(tone(), [call(200)], 1);
    mix.tick(20);
    expect(mix.queuedMs).toBe(40);
    expect(audible.at(-1)?.tgs).toEqual([100]);

    mix.setRole(role({ permissions: [...listen], mutedTalkgroups: [100] }));
    expect(audible.at(-1)?.tgs).toEqual([]);
    expect(mix.queuedMs).toBe(20);
    mix.setRole(builtinRoles.listener);
    mix.tick(60);
    expect(writes.filter(({ frame }) => peak(frame) > 0).map(({ at }) => at)).toEqual([20, 40]);
    expect(audible.at(-1)?.tgs).toEqual([200]);
  });

  test('increasing delay holds frames already released into the ready queue until their new due time', () => {
    const { mix, writes, audible } = mixFor(builtinRoles.listener);
    mix.tick(0);
    mix.offer(tone(), [call(100)], 1);
    mix.tick(1); // A frame is ready, but there is no output slot until 20 ms.
    mix.setRole(role({ permissions: [...listen], delaySeconds: 5 }));
    mix.offer(tone(), [call(200)], 20);
    mix.tick(5000);
    expect(writes.every(({ frame }) => peak(frame) === 0)).toBe(true);
    expect(audible).toEqual([]);
    mix.tick(5020);
    mix.tick(5040);
    expect(writes.filter(({ frame }) => peak(frame) > 0).map(({ at }) => at)).toEqual([5020, 5040]);
    expect(audible).toEqual([{ delayMs: 5000, tgs: [100] }, { delayMs: 5000, tgs: [200] }]);
  });

  test('losing audio.listen removes the track and drops the queue', () => {
    const { mix, tracks } = mixFor(builtinRoles.listener);
    mix.offer(tone(), [call(1)], 0);
    mix.setRole(builtinRoles.monitor);
    expect(tracks.at(-1)).toBeUndefined();
    expect(mix.hasTrack).toBe(false);
    expect(mix.queuedMs).toBe(0);
  });

  test('the audible call clears after silence', () => {
    const { mix, audible } = mixFor(builtinRoles.listener);
    mix.tick(0);
    mix.offer(tone(), [call(7)], 0);
    mix.tick(40);
    mix.tick(2000);
    expect(audible.map((entry) => entry.tgs)).toEqual([[7], []]);
  });

  test('a stalled clock does not write a burst of frames', () => {
    const { mix, writes } = mixFor(builtinRoles.listener);
    mix.tick(0);
    writes.length = 0;
    mix.tick(60_000);
    expect(writes.length).toBeLessThanOrEqual(2);
  });
});

describe('resampler', () => {
  const pcm = (...values: number[]) => new Uint8Array(Int16Array.from(values).buffer);
  test('turns 8 kHz into six times as many 48 kHz samples without clipping', () => {
    const out = new Resampler().process(pcm(0, 16384, 32767, -32768), 1);
    expect(out).toHaveLength(24);
    expect(out[11]).toBeCloseTo(0.5, 5);
    expect(Math.max(...out)).toBeLessThanOrEqual(1);
    expect(Math.min(...out)).toBeGreaterThanOrEqual(-1);
  });

  test('averages stereo to mono and carries the last sample across blocks', () => {
    const resampler = new Resampler();
    expect(resampler.process(pcm(1000, 3000), 2)[5]).toBeCloseTo(2000 / 32768, 6);
    const next = resampler.process(pcm(4000, 4000), 2);
    expect(next[0]).toBeGreaterThan(2000 / 32768);
  });
});

test('tagged lanes align once and each listener receives only its own group', () => {
  const { audio, feed, listener, tick } = taggedHost();
  const a = listener({ selection: { kind: 'only', ids: [100] }, audioMode: 'mix' });
  const b = listener({ selection: { kind: 'only', ids: [200] }, audioMode: 'priority' });
  feed(100, 8192);
  feed(200, -16384);
  tick(100);
  expect(a.writes.at(-1)?.frame.at(-1)).toBe(0.25);
  expect(b.writes.at(-1)?.frame.at(-1)).toBe(-0.5);
  expect(a.audible.at(-1)).toEqual([100]);
  expect(b.audible.at(-1)).toEqual([200]);
  audio.close();
});

test('revoking one delayed source preserves the other and never replays the revoked contribution', () => {
  const { audio, feed, listener, tick } = taggedHost();
  const a = listener({ selection: { kind: 'allAllowed' }, audioMode: 'mix' }, 1);
  feed(100, 8192);
  feed(200, -16384);
  tick(60);
  audio.revokeTaggedSource('100');
  tick(1060);
  expect(a.writes.at(-1)?.frame.at(-1)).toBe(-0.5);
  expect(a.audible.at(-1)).toEqual([200]);
  audio.close();
});

test('editing selection during alignment or delay permanently removes ineligible samples', () => {
  for (const editAt of [20, 60]) {
    const { audio, feed, listener, tick } = taggedHost();
    const all = { selection: { kind: 'allAllowed' }, audioMode: 'mix' } as const;
    const a = listener(all, 1);
    feed(100, 8192);
    feed(200, -16384);
    tick(editAt);
    a.update({ selection: { kind: 'only', ids: [200] }, audioMode: 'priority' });
    a.update(all);
    tick(1060);
    expect(a.writes.at(-1)?.frame.at(-1)).toBe(-0.5);
    audio.close();
  }
});

test('a reconnect during overlap hears only newly captured PCM allowed by its saved selection', () => {
  const { audio, feed, listener, tick } = taggedHost();
  const saved: ReceivePreferences = { selection: { kind: 'only', ids: [100] }, audioMode: 'mix' };
  const old = listener(saved);
  const other = listener({ selection: { kind: 'only', ids: [200] }, audioMode: 'priority' });
  feed(100, 8192);
  feed(200, -16384);
  tick(20);
  old.detach();
  const resumed = listener(saved);
  feed(100, 4096, {}, 160);
  feed(200, -8192, {}, 160);
  tick(60);
  expect(resumed.writes.at(-1)?.frame.at(-1)).toBe(0);
  expect(other.writes.at(-1)?.frame.at(-1)).toBe(-0.5);
  tick(80);
  expect(resumed.writes.at(-1)?.frame.at(-1)).toBe(0.125);
  expect(other.writes.at(-1)?.frame.at(-1)).toBe(-0.25);
  expect(resumed.audible).toEqual([[100]]);
  expect(other.audible).toEqual([[200]]);
  audio.close();
});

test('mix averages contributors and priority picks the highest ranked permitted source', () => {
  const { audio, feed, listener, tick } = taggedHost();
  const a = listener({ selection: { kind: 'allAllowed' }, audioMode: 'mix' });
  const b = listener({ selection: { kind: 'allAllowed' }, audioMode: 'priority' });
  feed(100, 8192, { priority: 2 });
  feed(200, -16384, { priority: 1 });
  feed(300, 32767, { priority: 3, enc: true });
  feed(400, 32767, { priority: 4, streamAllowed: false });
  tick(60);
  expect(a.writes.at(-1)?.frame.at(-1)).toBe(-0.125);
  expect(b.writes.at(-1)?.frame.at(-1)).toBe(0.25);
  expect(a.audible.at(-1)).toEqual([100, 200]);
  expect(b.audible.at(-1)).toEqual([100]);
  audio.close();
});

describe('encrypted calls: red means no audio for anyone', () => {
  const all = { selection: { kind: 'allAllowed' }, audioMode: 'mix' } as const;
  const hears = role({ permissions: ['audio.listen', 'audio.decrypted'] });
  const owner = builtinRoles.owner;
  const loud = (writes: { frame: Float32Array }[]) => writes.some(({ frame }) => peak(frame) > 0);

  test('a key applied (green) plays to a role with audio.decrypted and marks the call audible as encrypted and decrypted', () => {
    const { audio, feed, listener, tick } = taggedHost();
    const a = listener(all, 0, hears);
    feed(100, 8192, { enc: true, decryptable: true });
    tick(60);
    expect(loud(a.writes)).toBe(true);
    expect(a.entries.at(-1)).toEqual([expect.objectContaining({ tg_id: 100, enc: true, decrypted: true })]);
    audio.close();
  });

  test('no key (red) reaches no client: not a role with audio.decrypted, not Owner, not a listener, and nothing is audible', () => {
    const { audio, feed, listener, tick } = taggedHost();
    const clients = [listener(all, 0, hears), listener(all, 0, owner), listener(all, 0), listener(all, 0, role({ permissions: ['audio.listen', 'audio.decrypted'], delaySeconds: 1 }))];
    feed(100, 8192, { enc: true, decryptable: false });
    feed(200, 8192, { enc: true });
    tick(60);
    tick(2000);
    for (const client of clients) {
      expect(loud(client.writes)).toBe(false);
      expect(client.audible.every((tgs) => tgs.length === 0)).toBe(true);
    }
    audio.close();
  });

  test('two simultaneous calls in different states: only the keyed one is heard and audible', () => {
    const { audio, feed, listener, tick } = taggedHost();
    const a = listener(all, 0, hears);
    feed(100, 8192, { enc: true, decryptable: true });
    feed(200, 8192, { enc: true, decryptable: false });
    feed(300, 8192);
    tick(60);
    expect(a.audible.at(-1)).toEqual([100, 300]);
    expect(a.entries.at(-1)?.map((entry) => [entry.tg_id, entry.enc, entry.decrypted])).toEqual([[100, true, true], [300, false, undefined]]);
    audio.close();
  });

  test('a clear call is not marked, and a role without audio.decrypted never hears even a keyed call', () => {
    const { audio, feed, listener, tick } = taggedHost();
    const plain = listener(all, 0);
    feed(100, 8192, { enc: true, decryptable: true });
    feed(300, 8192);
    tick(60);
    expect(plain.audible.at(-1)).toEqual([300]);
    expect(plain.entries.at(-1)?.[0]).not.toHaveProperty('decrypted');
    audio.close();
  });

  test('a wrong key still counts as a key: the host cannot tell, so the keyed call plays (the decoder yields noise)', () => {
    const { audio, feed, listener, tick } = taggedHost();
    const a = listener(all, 0, hears);
    // The decoder reports decryptable for any key of the right width; what it produced for a wrong key is noise, and it is forwarded as audio.
    feed(100, 12345, { enc: true, decryptable: true });
    tick(60);
    expect(loud(a.writes)).toBe(true);
    audio.close();
  });

  test('legacy PCM never carries an encrypted call, keyed or not', () => {
    const { audio, listener, tick } = taggedHost();
    const a = listener({ selection: { kind: 'allAllowed' }, audioMode: 'priority' }, 0, hears);
    audio.pushCall({ slots: [{ slot: 0, state: 2, kind: 2, tg_id: 100, call_epoch: '1', enc: true, decrypted: true, decryptable: true }] });
    audio.pushPcm(new Uint8Array(new Int16Array(160).fill(8192).buffer), { sampleRate: 8000, channels: 1 });
    tick(1000);
    expect(loud(a.writes)).toBe(false);
    audio.close();
  });
});

test('legacy PCM does not release a queued call after its encryption classification changes', () => {
  const { audio, listener, tick } = taggedHost();
  const a = listener({ selection: { kind: 'only', ids: [100] }, audioMode: 'priority' }, 1);
  const update = (enc: boolean) => audio.pushCall({ slots: [{ slot: 0, state: 2, kind: 2, tg_id: 100, call_epoch: '1', enc }] });
  update(false);
  audio.pushPcm(new Uint8Array(new Int16Array(160).fill(8192).buffer), { sampleRate: 8000, channels: 1 });
  expect(audio.stats()[0]?.gated).toBe(0);
  update(true);
  tick(1000);
  expect(a.writes.every(({ frame }) => peak(frame) === 0)).toBe(true);
  audio.close();
});

function taggedHost() {
  let now = 0;
  const sinks: TrackSink[] = [];
  const audio = new HostAudio({ now: () => now, manualTick: true, createSink: () => sinks.shift()! });
  return {
    audio,
    tick(at: number) { now = at; audio.tick(); },
    feed(tg: number, value: number, extra: Partial<TaggedAudioSource> = {}, samplePos = 0) {
      const block: TaggedPcmBlock = { lane: `lane-${tg}`, generation: 1, callId: String(tg), slot: 0,
        samplePos, samples: new Int16Array(160).fill(value) };
      const { lane, generation, callId, slot } = block;
      audio.setTaggedSource({ lane, generation, callId, slot, tg, src: 123, enc: false, kind: 'group', streamAllowed: true, ...extra });
      audio.pushTaggedPcm(block);
    },
    listener(preferences: ReceivePreferences, delaySeconds = 0, base: Role = builtinRoles.listener) {
      const { sink, writes } = fakeSink();
      sinks.push(sink);
      const audible: number[][] = [];
      const entries: (readonly CallInfo[])[] = [];
      let update!: (preferences: ReceivePreferences) => void;
      const client: AudioClient = {
        ready: true, peer: undefined, role: { ...base, delaySeconds }, receivePreferences: preferences,
        onReady() {}, onClose() {}, onRoleChange() {}, onRtc() {}, sendRtc: () => false,
        onReceivePreferences(listener) { update = listener; },
        publishAudible(_delay, calls) { audible.push(calls.map((entry) => entry.tg_id)); entries.push(calls); return true; },
      };
      const detach = audio.attach(client);
      return { writes, audible, entries, update, detach };
    },
  };
}
