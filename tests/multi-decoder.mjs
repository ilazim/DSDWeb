// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { openComplexRing } from '../packages/engine/src/complex-ring.ts';

const fixtures = new URL('../third_party/dsd-neo/tests/fixtures/iq/', import.meta.url);

export function iqFixture(name) {
  return readFileSync(new URL(`${name}.iq`, fixtures));
}

export function cu8ToComplex(data) {
  return Float32Array.from(data, byte => (byte - 127.5) / 127.5);
}

export function loadReplay(engine, name) {
  const metadata = JSON.parse(readFileSync(new URL(`${name}.iq.json`, fixtures), 'utf8'));
  metadata.data_file = 'input.iq';
  engine.FS.writeFile('/input.iq', iqFixture(name));
  engine.FS.writeFile('/input.iq.json', JSON.stringify(metadata));
  return ['--iq-replay', '/input.iq.json'];
}

// Exercise the same socket-free session as the browser, using the modular wasm directly under Node.
export async function startDecoder(variant, options = {}, topics = []) {
  const { default: create } = await import(variant);
  const messages = [];
  const logs = [];
  const commands = [];
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';
  let ready = false;
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });
  let fail;
  const failed = new Promise((_, reject) => { fail = reject; });
  // The caller can start writing I/Q before awaiting the final result.
  void failed.catch(() => {});
  let voice;
  const engine = await create({
    print: text => logs.push(text), printErr: text => logs.push(text), stdout: () => {},
    onExit: code => finish(code),
    onAbort: reason => fail(new Error(String(reason))),
    apiReady: () => ready,
    apiRead(target) {
      const bytes = commands[0];
      if (!bytes) return -2;
      const count = Math.min(bytes.length, target.length);
      target.set(bytes.subarray(0, count));
      if (count === bytes.length) commands.shift();
      else commands[0] = bytes.subarray(count);
      return count;
    },
    apiWrite(bytes) {
      const lines = (pending + decoder.decode(bytes.slice(), { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        messages.push(message);
        if (message.type === 'welcome') {
          if (topics.length) commands.push(encoder.encode(`${JSON.stringify({ id: 1, cmd: 'subscribe', params: { topics } })}\n`));
          else ready = true;
        } else if (message.id === 1) {
          assert.equal(message.ok, true, line);
          ready = true;
        }
      }
    },
    voiceGeneration: () => voice?.generation ?? 0,
    ...options,
  });
  const outcome = Promise.race([exited, failed]);
  void outcome.catch(() => {});
  return {
    engine, exited: outcome, messages, logs,
    close() { voice?.close(); },
    run(args) {
      try {
        engine.callMain(['--frontend', 'none', '-o', '-', ...args, '--api', '1']);
      } catch (error) {
        if (error?.name !== 'ExitStatus') throw error;
      }
    },
    openVoice() {
      voice = openComplexRing({ memory: engine.HEAPU8.buffer, pointer: engine._dsd_web_complex_ring() });
      engine._dsd_web_voice_output_enable();
      return voice;
    },
  };
}

export async function until(predicate, label) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(5);
  }
}

export async function feedVoice(ring, samples, generation, startPosition) {
  await until(() => ring.generation === generation, 'voice assignment');
  for (let offset = 0; offset < samples.length; offset += 1920) {
    const block = new Float32Array(1920);
    block.set(samples.subarray(offset, offset + block.length));
    // Run at host pace so the fixture models a live writer and does not overflow the ring.
    assert.equal(ring.write({ samples: block, samplePos: startPosition + offset / 2, generation }), true);
    await delay(18);
  }
}
