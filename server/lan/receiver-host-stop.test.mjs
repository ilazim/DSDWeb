// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { rootCertificates } from 'node:tls';

const launcher = new URL('./receiver-host.mjs', import.meta.url);
const mockWorker = `
  import { spawn } from 'node:child_process';
  import { once } from 'node:events';
  import { unlink, writeFile } from 'node:fs/promises';
  import { setTimeout as sleep } from 'node:timers/promises';

  const children = [];
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(child, 'spawn');
    children.push(child);
  }
  await writeFile('pids', [process.pid, ...children.map((child) => child.pid)].join(' ') + '\\n');
  if (!process.env.TEST_STOP_DURING_STARTUP) await writeFile('ready', 'replay');
  for (;;) {
    try { await unlink('stop.request'); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await sleep(10);
  }
  await writeFile('stop-consumed', 'yes\\n');
  if (!process.env.TEST_STUCK_WORKER) {
    await Promise.all(children.map((child) => {
      const exited = once(child, 'exit');
      child.kill();
      return exited;
    }));
  }
`;

async function readEventually(path) {
  for (let i = 0; i < 40; i++) {
    const data = await readFile(path, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (data !== undefined && data.endsWith('\n')) return data.trimEnd();
    await sleep(50);
  }
  throw new Error(`Expected ${path} to be written`);
}

function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
  } else {
    try { process.kill(-pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

async function assertStopped(pid) {
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    // A reparented child can be dead but still await reaping in a Linux test container.
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/stat`, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!status || status.slice(status.lastIndexOf(')') + 2).startsWith('Z ')) return;
    }
    await sleep(50);
  }
  assert.fail(`Mock process ${pid} is still running`);
}

async function fixture(t, { stuck = false, duringStartup = false } = {}) {
  const root = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-stop-'));
  const state = join(root, 'state');
  const entry = join(root, 'receiver-host.mjs');
  const config = join(root, 'host.json');
  const children = [];
  let pids = [];
  t.after(async () => {
    // The Linux worker starts a separate process group from the supervisor.
    if (pids.length && children.some((child) => child.exitCode === null && child.signalCode === null)) killTree(pids[0]);
    for (const child of children) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  await Promise.all([
    mkdir(state, { mode: 0o700 }), mkdir(join(root, 'web')),
    copyFile(launcher, entry), writeFile(join(root, 'host-runner.mjs'), mockWorker),
    writeFile(join(root, 'admin.pem'), rootCertificates[0]),
    writeFile(join(root, 'admin.key'), ''), writeFile(join(root, 'receiver.cfg'), ''),
    writeFile(config, JSON.stringify({ state: 'state', adminCertificate: 'admin.pem', adminKey: 'admin.key',
      receiverConfig: 'receiver.cfg', endpoint: '-', admin: '-', action: 'replay' })),
  ]);
  const run = (verb, target) => {
    const child = spawn(process.execPath, [entry, verb, target], {
      detached: process.platform === 'linux', windowsHide: true, stdio: 'ignore',
      env: { ...process.env, TEST_STUCK_WORKER: stuck ? '1' : '', TEST_STOP_DURING_STARTUP: duringStartup ? '1' : '' },
    });
    children.push(child);
    const exited = once(child, 'exit').then(([code]) => code);
    return { child, exited };
  };
  const serve = async () => {
    const service = run('serve', config);
    pids = (await readEventually(join(state, 'pids'))).split(' ').map(Number);
    return { ...service, pids };
  };
  return { state, run, serve, config };
}

// Each case has its own directory and mock process tree; no network, browser or receiver is used.
test('packaged stop permits graceful shutdown before readiness', { timeout: 6000 }, async (t) => {
  const { state, run, serve } = await fixture(t, { duringStartup: true });
  const service = await serve();
  const stops = [run('stop', state), run('stop', state)];
  assert.deepEqual(await Promise.all(stops.map(({ exited }) => exited)), [0, 0]);
  assert.equal(await service.exited, 0);
  await access(join(state, 'stop-consumed'));
  for (const pid of service.pids) await assertStopped(pid);
  await assert.rejects(access(join(state, 'host.lock')), { code: 'ENOENT' });
});

for (const external of [false, true]) {
  test(`${external ? 'direct mailbox' : 'packaged CLI'} stop cleans up a wedged worker and its children`,
    { timeout: 22_000 }, async (t) => {
      const { state, run, serve } = await fixture(t, { stuck: true });
      const service = await serve();
      const stop = external ? undefined : run('stop', state);
      if (external) await writeFile(join(state, 'stop.request'), '');
      await readEventually(join(state, 'stop-consumed'));
      if (stop) assert.equal(await stop.exited, 0);
      assert.equal(await service.exited, 1);
      for (const pid of service.pids) await assertStopped(pid);
      await assert.rejects(access(join(state, 'host.lock')), { code: 'ENOENT' });
    });
}

test('a stale worker stop request cannot start a host', { timeout: 6000 }, async (t) => {
  const { state, run, config } = await fixture(t);
  assert.equal(await run('stop', state).exited, 0);
  await assert.rejects(access(join(state, 'stop.request')), { code: 'ENOENT' });
  await writeFile(join(state, 'stop.request'), '');
  assert.equal(await run('serve', config).exited, 1);
  await assert.rejects(access(join(state, 'pids')), { code: 'ENOENT' });
  await assert.rejects(access(join(state, 'host.lock')), { code: 'ENOENT' });
});
