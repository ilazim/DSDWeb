// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeHostMessage, type HostMessage } from '../packages/remote/src/protocol';
import { filterFrame } from '../packages/remote/src/filter';

const [runner, native, fixtures] = process.argv.slice(2);
assert(runner && native && fixtures, 'usage: smoke-telemetry <runner> <native decoder> <upstream iq fixtures>');
const directory = mkdtempSync(join(tmpdir(), 'dsdweb telemetry '));
try {
  const config = join(directory, 'replay.conf');
  writeFileSync(config, [
    `decoder=${resolve(native)}`, 'source=iq', `input=${resolve(fixtures, 'p25p1_c4fm_vc.iq.json')}`,
    'mode=p25-phase1', 'timeout_seconds=12', '',
  ].join('\n'));
  const result = spawnSync(resolve(runner), ['replay', '--config', config, '--telemetry'], {
    encoding: 'utf8', timeout: 20_000, windowsHide: true,
    env: { ...process.env, DSD_NEO_CONFIG: 'not-a-config', DSD_NEO_API_BIND: '0.0.0.0', DSD_NEO_API_TOKEN: 'not-the-native-token' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  let up = false;
  let status = false;
  let system = false;
  let active = false;
  let last: HostMessage | undefined;
  for (const line of result.stdout.trim().split('\n')) {
    const parsed = decodeHostMessage(line);
    assert(parsed.ok, `invalid Remote v3 frame: ${line}`);
    const frame = parsed.message;
    last = frame;
    assert(frame.type === 'health' || frame.type === 'live', `unexpected message ${frame.type}`);
    if (frame.type === 'health') {
      assert.equal(frame.input, 'iq');
      assert.equal(frame.controls, undefined);
      up ||= frame.up;
    } else if (frame.topic === 'status') {
      assert.equal(frame.data.tunable, false);
      assert(!Object.hasOwn(frame.data, 'slots'));
      status ||= frame.data.available === true;
    } else if (frame.topic === 'system') {
      assert(!Object.hasOwn(frame.data, 'vc_freq_hz'));
      assert(!Object.hasOwn(frame.data, 'identity'));
      system ||= frame.data.center_freq_hz === 851_375_000;
    } else {
      assert.equal(frame.topic, 'call');
      const slots = frame.data.slots as Record<string, unknown>[];
      const limitedRole = { name: 'Metadata', permissions: ['live.view'] } as const;
      assert.deepEqual(filterFrame({ ...limitedRole, permissions: [...limitedRole.permissions] }, 'call', frame.data)?.slots, []);
      for (const slot of slots) {
        assert.equal(slot.tg_id, 0);
        assert.notEqual(slot.enc, false);
        assert(!Object.hasOwn(slot, 'src_id'));
        active ||= slot.state === 2 && slot.protocol_label === 'P25p1';
      }
    }
  }
  assert(up && status && system && active, `expected ready/status/system/active call, saw ${up}/${status}/${system}/${active}\n${result.stdout}`);
  assert(last?.type === 'live' && last.topic === 'status' && last.data.available === false, 'EOF must clear status');
  assert(!result.stdout.includes('not-the-native-token'));
  console.log('Native I/Q verified: Remote v3 health, status and redacted P25 call activity; EOF cleared the feed.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
