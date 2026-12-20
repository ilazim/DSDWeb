# @dsdweb/trunking

The multi-decoder scheduler, as pure TypeScript. It decides which admitted grant gets which voice lane and which
calls local playback hears. It has no engine, app, worker or DOM imports; the only dependency is `fitsSpan` from
`@dsdweb/shared`.

## Contract

`TypedGrant` and `VoiceCallEvent` in [`src/types.ts`](src/types.ts) mirror the multi-decoder contract. They move to
`packages/shared` once that lands, and this package imports them from there.

## Use

```ts
const scheduler = new Scheduler({
  span: { centerHz, rateHz },        // the tuner's physical centre, for fitsSpan
  site: 'p25:BEE00:C7B:1:14',        // grants from any other site are dropped
  policy: { list, followListed: true, skipEncrypted: false, muteEncrypted: true, hold: null, hangtimeMs: 2_000 },
  now: () => performance.now(),      // injectable; tests pass a fake clock
});

scheduler.subscribe((event) => {
  // assign, release, outOfSpan, blocked, callStart, callEnd, lanes
});
scheduler.grant(typedGrant);         // from the control decoder
scheduler.voiceEvent(voiceCallEvent); // from a voice decoder
scheduler.laneReady(lane, generation);
scheduler.tick(nowMs);               // timers: 1 s acquisition and inactivity, hangtime, 60 s idle teardown
```

`lanes()` and `activeCalls()` are the UI snapshots. `pickAudible(calls, mode)` returns the local call IDs for
`priority` (highest list priority, current winner kept on a tie) or `mix`; muted calls are never audible.

## Decisions

- One lane per RF carrier; both TDMA slots share it. No cap: every admitted in-span grant gets a lane, reusing the
  carrier's lane, then an idle warm lane, then a new one.
- Lanes stay for `hangtimeMs` after a call, then idle for 60 s; one idle lane is always kept warm.
- A repeat or update merges into the call on the same site, carrier and slot. A different call there supersedes the
  old one, even when the new one is then blocked by policy.
- Grants older than 3 s are stale. `fitsSpan` decides in-span: 80% of the rate, 22.5 kHz around DC and a 12.5 kHz
  half-width.
- Lockout (a `B`/`DE` row or the session list) excludes a talkgroup; `followListed` admits only listed ones; `hold`
  admits only the held talkgroup after lockout; skip-encrypted rejects known encryption and ends a muted acquisition
  once the decoder classifies it; mute-encrypted admits and mutes.
