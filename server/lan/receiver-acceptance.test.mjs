// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReceiverAcceptance } from './receiver-acceptance.ts';

const marker = { type: 'receiver-terminal', version: 1, timeoutSeconds: 60, outcome: 'deadline-reaped' };
const withHealth = (down = true) => {
  const scope = new ReceiverAcceptance({ source: 'rtl-sdr', cc: 1, tg: 1, limitMs: 60_000 });
  assert.equal(scope.observe({ type: 'health', input: 'rtl-sdr', up: true }), true);
  if (down) assert.equal(scope.observe({ type: 'health', input: 'rtl-sdr', up: false }), true);
  return scope;
};

test('live deadline requires a final private receipt, exit 1 and successful cleanup', () => {
  const scope = withHealth();
  assert.equal(scope.observe(marker), false);
  assert.equal(scope.finish(1, false, true), true);
  assert.equal(scope.snapshot().deadlineReaped, true);

  for (const { receipt = marker, code = 1, stop = false, cleaned = true, down = true } of [
    { receipt: null }, { receipt: { ...marker, outcome: 'native-exit' } }, { receipt: { ...marker, outcome: 'failed' } },
    { receipt: { ...marker, outcome: 'interrupted' } }, { code: 0 }, { code: null }, { stop: true }, { cleaned: false }, { down: false },
  ]) {
    const rejected = withHealth(down);
    if (receipt) assert.equal(rejected.observe(receipt), false);
    assert.equal(rejected.finish(code, stop, cleaned), false);
  }
});

test('rejects malformed, duplicate, trailing, and unexpected terminal records', () => {
  for (const change of [{ timeoutSeconds: 180 }, { version: 2 }, { outcome: 'unknown' }, { extra: true }]) {
    assert.throws(() => withHealth().observe({ ...marker, ...change }), /Invalid final receiver outcome/);
  }
  for (const trailing of [marker, { type: 'clear-pcm-reset' }]) {
    const scope = withHealth();
    scope.observe(marker);
    assert.throws(() => scope.observe(trailing), /after the final receiver outcome/);
    assert.equal(scope.finish(1, false, false), false);
  }
  const replay = new ReceiverAcceptance({ source: 'iq', cc: 2, tg: 100, limitMs: 15_000 });
  assert.throws(() => replay.observe(marker), /Invalid final receiver outcome/);
  replay.finish(0, false, true);
  assert.equal('deadlineReaped' in replay.snapshot(), false);
});
