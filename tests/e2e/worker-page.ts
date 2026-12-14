// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, type EngineExit, type VoiceMode } from '@dsdweb/engine';

const engine = createEngine({ moduleUrl: '/packages/engine/dist/browser/dsd-neo.mjs' });

async function fetchBytes(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function decodeWorkerWav(fixture: string, mode: VoiceMode) {
  const data = await fetchBytes(`/build/test-results/wav/${fixture}.wav`);
  const messages: unknown[] = [];
  const log: string[] = [];
  const statuses: string[] = [];
  const catalog: { count?: number; hasQuit?: boolean } = {};
  const unsubscribe = engine.subscribe(['call', 'system', 'status'], (message) => messages.push(message));
  const unlog = engine.onLog((line) => log.push(line));
  const unstatus = engine.onStatus((status) => statuses.push(status));
  let unexit = () => {};
  try {
    const ended = new Promise<EngineExit>((resolve) => {
      unexit = engine.onExit(resolve);
    });
    const welcome = await engine.start({
      input: { kind: 'wav', data }, mode,
      async beforeDecode(command) {
        const response = await command('list_commands');
        if (!response.ok) throw new Error(response.error.message);
        catalog.count = response.commands.length;
        catalog.hasQuit = response.commands.some(({ name }) => name === 'quit');
      },
    });
    const exit = await ended;
    return { welcome, catalog, statuses, exit, messages, log: log.join('\n').replace(/\x1b\[[0-9;]*m/g, '') };
  } catch (error) {
    throw new Error(`${error}\n${log.join('\n')}`);
  } finally {
    unsubscribe();
    unlog();
    unstatus();
    unexit();
    await engine.stop();
  }
}

async function stopWorkerReplay(fixture: string) {
  const base = `/third_party/dsd-neo/tests/fixtures/iq/${fixture}`;
  const [data, sidecar] = await Promise.all([
    fetchBytes(`${base}.iq`), fetchBytes(`${base}.iq.json`).then((bytes) => new TextDecoder().decode(bytes)),
  ]);
  let unexit = () => {};
  try {
    const ended = new Promise<EngineExit>((resolve) => {
      unexit = engine.onExit(resolve);
    });
    await engine.start({ input: { kind: 'iq', data, sidecar }, mode: 'p25-phase1', replayRate: 'realtime' });
    const ping = await engine.command('ping');
    await Promise.all([engine.stop(), engine.stop()]);
    return { ping, exit: await ended };
  } finally {
    unexit();
    await engine.stop();
  }
}

declare global {
  interface Window {
    decodeWorkerWav: typeof decodeWorkerWav;
    stopWorkerReplay: typeof stopWorkerReplay;
  }
}

window.decodeWorkerWav = decodeWorkerWav;
window.stopWorkerReplay = stopWorkerReplay;
