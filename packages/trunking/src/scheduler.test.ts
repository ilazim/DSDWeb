// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { Scheduler, pickAudible, type SchedulerOptions } from './scheduler';
import type { Policy } from './policy';
import type { SchedulerEvent, TypedGrant, VoiceCallEvent } from './types';

const SITE = 'p25:BEE00:C7B:1:14';
const span = { centerHz: 851_000_000, rateHz: 1_024_000 };
const carrier = 851_100_000;
const other = 850_900_000;

class FakeClock {
  value = 1_700_000_000_000;
  readonly now = () => this.value;
  advance(ms: number) {
    this.value += ms;
    return this.value;
  }
}

function setup(policy: Partial<Policy> = {}, extra: Partial<SchedulerOptions> = {}) {
  const clock = new FakeClock();
  const scheduler = new Scheduler({ span, site: SITE, now: clock.now, policy, ...extra });
  const events: SchedulerEvent[] = [];
  scheduler.subscribe((event) => events.push(event));
  let seq = 0;
  const grant = (change: Partial<TypedGrant> = {}): TypedGrant => ({
    id: `grant-${++seq}`, site: SITE, freqHz: carrier, slot: 0, protocol: 'dmr', kind: 'group',
    tg: 100, src: 500, enc: false, emergency: false, update: false, atMs: clock.value, ...change,
  });
  const voice = (lane: string, generation: number, state: VoiceCallEvent['state'], change: Partial<VoiceCallEvent> = {}): VoiceCallEvent => ({
    lane, generation, callId: `vc-${lane}`, slot: 0, state, tg: 100, src: 500, enc: false, decryptable: false, algid: null, kid: null,
    atMs: clock.value, ...change,
  });
  const of = <T extends SchedulerEvent['type']>(type: T) =>
    events.filter((event): event is Extract<SchedulerEvent, { type: T }> => event.type === type);
  return { clock, scheduler, events, grant, voice, of };
}

type Harness = ReturnType<typeof setup>;

function start(h: Harness, lane: string, generation: number, change: Partial<VoiceCallEvent> = {}) {
  h.scheduler.laneReady(lane, generation);
  h.scheduler.voiceEvent(h.voice(lane, generation, 'start', change));
}

describe('grant admission', () => {
  it('merges duplicate grants and updates into one lane and one call', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    h.scheduler.grant(h.grant({ update: true }));
    h.scheduler.grant(h.grant());
    expect(h.of('assign')).toHaveLength(1);
    expect(h.scheduler.lanes()).toHaveLength(1);
    expect(h.scheduler.calls()).toHaveLength(1);
    expect(h.scheduler.lanes()[0].calls[0]).toMatchObject({ tg: 100, state: 'assigned' });

    start(h, h.of('assign')[0].lane, h.of('assign')[0].generation);
    h.scheduler.grant(h.grant({ enc: false }));
    expect(h.of('callStart')).toHaveLength(1);
    expect(h.scheduler.activeCalls()).toHaveLength(1);
  });

  it('merges a repeat that omits the source', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ src: 500 }));
    h.scheduler.grant(h.grant({ src: null, update: true }));
    expect(h.of('assign')).toHaveLength(1);
    expect(h.scheduler.calls()).toHaveLength(1);
    expect(h.of('callEnd')).toHaveLength(0);
  });

  it('gives simultaneous grants on different carriers their own lane', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ freqHz: other }));
    h.scheduler.grant(h.grant({ freqHz: carrier }));
    const lanes = h.of('assign');
    expect(lanes).toHaveLength(2);
    expect(lanes[0].lane).not.toBe(lanes[1].lane);
    expect(h.scheduler.lanes().map((lane) => lane.carrierHz).sort()).toEqual([other, carrier]);
  });

  it('shares one lane between the two TDMA slots on a carrier', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ slot: 0, tg: 100 }));
    h.scheduler.grant(h.grant({ slot: 1, tg: 200, src: 501 }));
    const assigns = h.of('assign');
    expect(h.scheduler.lanes()).toHaveLength(1);
    expect(assigns).toHaveLength(2);
    expect(assigns[0].lane).toBe(assigns[1].lane);
    expect(assigns[0].generation).toBe(assigns[1].generation);
    expect(assigns.map((event) => event.slotHint)).toEqual([0, 1]);
    expect(h.scheduler.lanes()[0].calls.map((call) => call.slot).sort()).toEqual([0, 1]);
  });

  it('supersedes the old call when a different call takes its carrier and slot', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ tg: 100 }));
    const first = h.of('assign')[0];
    start(h, first.lane, first.generation);

    h.scheduler.grant(h.grant({ tg: 200, src: 501 }));
    expect(h.of('callEnd')).toHaveLength(1);
    expect(h.of('callEnd')[0]).toMatchObject({ reason: 'superseded' });
    expect(h.of('callEnd')[0].call.tg).toBe(100);
    expect(h.of('assign')).toHaveLength(2);
    expect(h.of('assign')[1].lane).toBe(first.lane);
    expect(h.scheduler.calls().map((call) => call.tg)).toEqual([200]);
  });

  it('supersedes even when the new call is blocked by policy', () => {
    const h = setup({ lockout: [200] });
    h.scheduler.grant(h.grant({ tg: 100 }));
    const first = h.of('assign')[0];
    start(h, first.lane, first.generation);

    h.scheduler.grant(h.grant({ tg: 200, src: 501 }));
    expect(h.of('callEnd').map((event) => event.reason)).toEqual(['superseded']);
    expect(h.of('blocked')).toHaveLength(1);
    expect(h.scheduler.calls()).toHaveLength(0);
    expect(h.scheduler.lanes()).toHaveLength(1);
  });

  it('drops a grant older than three seconds', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ atMs: h.clock.value - 3_001 }));
    expect(h.of('assign')).toHaveLength(0);
    expect(h.scheduler.lanes()).toHaveLength(0);
    h.scheduler.grant(h.grant({ atMs: h.clock.value - 2_999 }));
    expect(h.of('assign')).toHaveLength(1);
  });

  it('ignores grants from another site', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ site: 'dmr:1:48:2130' }));
    expect(h.events.filter((event) => event.type !== 'lanes')).toHaveLength(0);
    expect(h.scheduler.lanes()).toHaveLength(0);
  });
});

describe('lanes and timers', () => {
  it('recycles a lane that never produces voice after one second', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    const assigned = h.of('assign')[0];
    h.clock.advance(999);
    h.scheduler.tick();
    expect(h.of('callEnd')).toHaveLength(0);
    h.clock.advance(2);
    h.scheduler.tick();
    expect(h.of('callEnd')).toHaveLength(1);
    expect(h.of('callEnd')[0].reason).toBe('timeout');
    expect(h.scheduler.lanes()[0].state).toBe('hangtime');
    expect(h.scheduler.lanes()[0].carrierHz).toBe(carrier);
    expect(assigned.generation).toBe(1);
  });

  it('ends an active call after one second without voice', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    const assigned = h.of('assign')[0];
    start(h, assigned.lane, assigned.generation);
    h.clock.advance(1_001);
    h.scheduler.tick();
    expect(h.of('callEnd').map((event) => event.reason)).toEqual(['timeout']);
  });

  it('keeps the lane through hangtime and reuses it on the same carrier', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ tg: 100 }));
    const first = h.of('assign')[0];
    start(h, first.lane, first.generation);
    h.scheduler.voiceEvent(h.voice(first.lane, first.generation, 'end', { reason: 'terminator' }));
    expect(h.of('callEnd')[0].reason).toBe('terminator');
    expect(h.scheduler.lanes()[0].state).toBe('hangtime');

    h.clock.advance(500);
    h.scheduler.grant(h.grant({ tg: 200, src: 501 }));
    expect(h.of('release')).toHaveLength(0);
    expect(h.scheduler.lanes()).toHaveLength(1);
    expect(h.of('assign')[1].lane).toBe(first.lane);
    expect(h.of('assign')[1].generation).toBe(first.generation + 1);
  });

  it('keeps one idle lane warm after the 60 s teardown', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ freqHz: carrier, tg: 100 }));
    h.scheduler.grant(h.grant({ freqHz: other, tg: 200, src: 501 }));
    for (const assigned of h.of('assign')) {
      const first = assigned.freqHz === carrier;
      start(h, assigned.lane, assigned.generation, { tg: first ? 100 : 200, src: first ? 500 : 501 });
    }
    for (const assigned of h.of('assign')) {
      h.scheduler.voiceEvent(h.voice(assigned.lane, assigned.generation, 'end'));
    }
    expect(h.scheduler.lanes()).toHaveLength(2);

    h.clock.advance(2_000);
    h.scheduler.tick();
    expect(h.scheduler.lanes().every((lane) => lane.state === 'idle' && lane.carrierHz === null)).toBe(true);

    h.clock.advance(60_000);
    h.scheduler.tick();
    expect(h.of('release')).toHaveLength(1);
    expect(h.scheduler.lanes()).toHaveLength(1);
    const spare = h.scheduler.lanes()[0];

    h.clock.advance(600_000);
    h.scheduler.tick();
    expect(h.scheduler.lanes()).toHaveLength(1);
    expect(h.scheduler.lanes()[0].id).toBe(spare.id);

    h.scheduler.grant(h.grant({ freqHz: carrier, tg: 300 }));
    expect(h.of('assign').at(-1)?.lane).toBe(spare.id);
  });

  it('ends one slot without ending the carrier\'s other slot', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ slot: 0, tg: 100 }));
    h.scheduler.grant(h.grant({ slot: 1, tg: 200, src: 501 }));
    const [first, second] = h.of('assign');
    start(h, first.lane, first.generation, { slot: 0, tg: 100 });
    start(h, second.lane, second.generation, { slot: 1, tg: 200, src: 501 });
    h.scheduler.voiceEvent(h.voice(first.lane, first.generation, 'end', { slot: 0, tg: 100 }));
    expect(h.of('callEnd')).toHaveLength(1);
    expect(h.scheduler.lanes()).toHaveLength(1);
    expect(h.scheduler.lanes()[0].state).toBe('active');
    expect(h.scheduler.activeCalls().map((call) => call.tg)).toEqual([200]);
  });

  it('opens a call when a late update arrives before its start', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    const assigned = h.of('assign')[0];
    h.scheduler.voiceEvent(h.voice(assigned.lane, assigned.generation, 'update'));
    expect(h.of('callStart')).toHaveLength(1);
    expect(h.scheduler.activeCalls()[0].decoderCallId).toBe(`vc-${assigned.lane}`);
  });

  it('ignores a ready acknowledgement for an old generation', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    const assigned = h.of('assign')[0];
    h.scheduler.laneReady(assigned.lane, assigned.generation + 5);
    expect(h.scheduler.lanes()[0].ready).toBe(false);
    h.scheduler.laneReady(assigned.lane, assigned.generation);
    expect(h.scheduler.lanes()[0].ready).toBe(true);
  });

  it('ignores voice from a stale generation', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    const assigned = h.of('assign')[0];
    h.scheduler.voiceEvent(h.voice(assigned.lane, assigned.generation + 1, 'start'));
    expect(h.of('callStart')).toHaveLength(0);
    expect(h.scheduler.calls()[0].state).toBe('assigned');
  });
});

describe('policy', () => {
  it('blocks a talkgroup locked out by the list or by the session', () => {
    const byList = setup({ list: [{ selector: '200', priority: 0, mode: 'B' }] });
    byList.scheduler.grant(byList.grant({ tg: 200 }));
    expect(byList.of('blocked').map((event) => event.reason)).toEqual(['lockout']);
    expect(byList.scheduler.lanes()).toHaveLength(0);

    const bySession = setup({ lockout: [100] });
    bySession.scheduler.grant(bySession.grant({ tg: 100 }));
    expect(bySession.of('blocked').map((event) => event.reason)).toEqual(['lockout']);
  });

  it('skips a known encrypted grant', () => {
    const h = setup({ skipEncrypted: true });
    h.scheduler.grant(h.grant({ enc: true }));
    expect(h.of('blocked').map((event) => event.reason)).toEqual(['encrypted']);
    expect(h.scheduler.lanes()).toHaveLength(0);
  });

  it('admits unknown encryption muted and ends it once the decoder classifies it', () => {
    const h = setup({ skipEncrypted: true });
    h.scheduler.grant(h.grant({ enc: null }));
    expect(h.scheduler.calls()[0].muted).toBe(true);
    const assigned = h.of('assign')[0];
    start(h, assigned.lane, assigned.generation, { enc: true });
    expect(h.of('callStart')).toHaveLength(0);
    expect(h.of('callEnd').map((event) => event.reason)).toEqual(['encrypted']);
  });

  it('mutes an encrypted call without dropping it', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ enc: true }));
    const assigned = h.of('assign')[0];
    start(h, assigned.lane, assigned.generation, { enc: true });
    const [started] = h.of('callStart');
    expect(started.call.muted).toBe(true);
    expect(h.scheduler.activeCalls()).toHaveLength(1);
    expect(h.scheduler.pickAudible()).toEqual([]);
  });

  it('plays an encrypted call when mute-encrypted is off', () => {
    const h = setup({ muteEncrypted: false });
    h.scheduler.grant(h.grant({ enc: true }));
    const assigned = h.of('assign')[0];
    start(h, assigned.lane, assigned.generation, { enc: true });
    expect(h.of('callStart')[0].call.muted).toBe(false);
    expect(h.scheduler.pickAudible()).toEqual([h.of('callStart')[0].call.callId]);
  });

  it('uses the voice decoder’s encryption classification after a contradictory grant repeat', () => {
    const h = setup();
    h.scheduler.grant(h.grant());
    const { lane, generation } = h.of('assign')[0];
    start(h, lane, generation, { enc: true });
    h.scheduler.grant(h.grant({ enc: false, update: true }));
    expect(h.scheduler.activeCalls()).toEqual([expect.objectContaining({ enc: true, muted: true })]);
  });

  it('admits only listed talkgroups when follow-listed is on', () => {
    const h = setup({ followListed: true, list: [{ selector: '100', priority: 10 }] });
    h.scheduler.grant(h.grant({ tg: 200 }));
    expect(h.of('blocked').map((event) => event.reason)).toEqual(['unlisted']);
    h.scheduler.grant(h.grant({ tg: 100 }));
    expect(h.scheduler.calls().map((call) => call.tg)).toEqual([100]);
    expect(h.scheduler.calls()[0].priority).toBe(10);
  });

  it('holds one talkgroup, over follow-listed but not over lockout', () => {
    const held = setup({ hold: 100, followListed: true });
    held.scheduler.grant(held.grant({ tg: 200 }));
    expect(held.of('blocked').map((event) => event.reason)).toEqual(['hold']);
    held.scheduler.grant(held.grant({ tg: 100 }));
    expect(held.scheduler.calls().map((call) => call.tg)).toEqual([100]);

    const locked = setup({ hold: 200, lockout: [200] });
    locked.scheduler.grant(locked.grant({ tg: 200 }));
    expect(locked.of('blocked').map((event) => event.reason)).toEqual(['lockout']);
  });

  it('re-evaluates active calls when the policy changes', () => {
    const h = setup({ list: [{ selector: '100', priority: 20 }] });
    h.scheduler.grant(h.grant({ tg: 100 }));
    const assigned = h.of('assign')[0];
    start(h, assigned.lane, assigned.generation);
    h.scheduler.setPolicy({ lockout: [100] });
    expect(h.of('callEnd').map((event) => event.reason)).toEqual(['policy']);
    expect(h.scheduler.calls()).toHaveLength(0);
  });
});

describe('span', () => {
  it('reports the DC hole, the edge and the in-span carriers', () => {
    const h = setup();
    const hole = { freqHz: span.centerHz + 20_000 };
    const edge = { freqHz: span.centerHz + 400_000 };
    h.scheduler.grant(h.grant(hole));
    h.scheduler.grant(h.grant(edge));
    expect(h.of('outOfSpan').map((event) => event.grant.freqHz)).toEqual([hole.freqHz, edge.freqHz]);

    const inside = span.centerHz + 397_100;
    h.scheduler.grant(h.grant({ freqHz: inside }));
    expect(h.of('outOfSpan')).toHaveLength(2);
    expect(h.scheduler.lanes().map((lane) => lane.carrierHz)).toEqual([inside]);
  });

  it('refuses the negative edge and the negative DC hole as well', () => {
    const h = setup();
    h.scheduler.grant(h.grant({ freqHz: span.centerHz - 20_000 }));
    h.scheduler.grant(h.grant({ freqHz: span.centerHz - 397_101 }));
    expect(h.of('outOfSpan')).toHaveLength(2);
    expect(h.scheduler.lanes()).toHaveLength(0);
  });
});

describe('playback', () => {
  it('picks the highest priority and keeps the current winner on a tie', () => {
    const low = { callId: 'a', priority: 10, startedAtMs: 100 };
    const first = { callId: 'b', priority: 40, startedAtMs: 200 };
    const second = { callId: 'c', priority: 40, startedAtMs: 300 };
    expect(pickAudible([low, first, second], 'priority')).toEqual(['b']);
    expect(pickAudible([low, first, second], 'priority', 'c')).toEqual(['c']);
    expect(pickAudible([low, first, second], 'priority', 'a')).toEqual(['b']);
    expect(pickAudible([{ ...second, muted: true }], 'priority')).toEqual([]);
  });

  it('mixes every unmuted call', () => {
    const calls = [{ callId: 'a', priority: 10 }, { callId: 'b', priority: 90 }, { callId: 'c', priority: 50, muted: true }];
    expect(pickAudible(calls, 'mix')).toEqual(['a', 'b']);
  });

  it('uses the scheduler list priority for active calls', () => {
    const h = setup({ list: [{ selector: '100', priority: 80 }, { selector: '200', priority: 40 }] });
    h.scheduler.grant(h.grant({ freqHz: carrier, tg: 100 }));
    h.scheduler.grant(h.grant({ freqHz: other, tg: 200, src: 501 }));
    for (const assigned of h.of('assign')) {
      const first = assigned.freqHz === carrier;
      start(h, assigned.lane, assigned.generation, { tg: first ? 100 : 200, src: first ? 500 : 501 });
    }
    const winner = h.scheduler.pickAudible();
    expect(winner).toHaveLength(1);
    expect(winner[0]).toBe(h.of('callStart').find((event) => event.call.tg === 100)?.call.callId);

    h.scheduler.setPolicy({ hold: 200 });
    expect(h.scheduler.activeCalls().map((call) => call.tg)).toEqual([200]);
    expect(h.scheduler.pickAudible()).toEqual([h.of('callStart')[1].call.callId]);
  });
});
