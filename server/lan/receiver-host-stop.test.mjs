// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { rootCertificates } from 'node:tls';
import { promisify } from 'node:util';

const launcher = new URL('./receiver-host.mjs', import.meta.url);
const mockWorker = `
  import { spawn } from 'node:child_process';
  import { once } from 'node:events';
  import { unlink, writeFile } from 'node:fs/promises';
  import { setTimeout as sleep } from 'node:timers/promises';

  const children = [];
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: i === 0 && process.env.TEST_DETACHED_BROWSER === '1', stdio: 'ignore',
    });
    await once(child, 'spawn');
    children.push(child);
  }
  await writeFile('browser-channel', process.argv.at(-1));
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

async function fixture(t, { stuck = false, duringStartup = false, rootDir } = {}) {
  const root = rootDir ?? await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-stop-'));
  const state = join(root, 'state');
  const entry = join(root, 'receiver-host.mjs');
  const config = join(root, 'host.json');
  const children = [];
  const cleanup = [];
  let pids = [];
  t.after(async () => {
    await Promise.all(cleanup.map((stop) => stop()));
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
  return { state, run, serve, config, entry, cleanup };
}

// Each case has its own directory and mock process tree; no network, browser or receiver is used.
test('the packaged launcher forwards only the supported browser channel', { timeout: 6000 }, async (t) => {
  const { state, run, serve, config, entry } = await fixture(t);
  const settings = JSON.parse(await readFile(config, 'utf8'));
  const supported = process.platform === 'linux';
  const invalidChannels = supported ? ['chrome', '/tmp/chrome', null] : ['chromium'];
  const exec = promisify(execFile);
  for (const browserChannel of invalidChannels) {
    await writeFile(config, JSON.stringify({ ...settings, browserChannel }));
    await assert.rejects(exec(process.execPath, [entry, 'serve', config], { windowsHide: true }),
      { code: 1, stderr: /browserChannel may only be set to "chromium" on Linux/ });
  }
  await assert.rejects(access(join(state, 'pids')), { code: 'ENOENT' });
  const validChannels = supported ? [undefined, 'chromium'] : [undefined];
  for (const browserChannel of validChannels) {
    await writeFile(config, JSON.stringify({ ...settings, browserChannel }));
    const service = await serve();
    assert.equal(await readFile(join(state, 'browser-channel'), 'utf8'), browserChannel ?? '');
    assert.equal(await run('stop', state).exited, 0);
    assert.equal(await service.exited, 0);
    await rm(join(state, 'pids'));
  }
});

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
      if (stop) assert.equal(await stop.exited, 1);
      assert.equal(await service.exited, 1);
      for (const pid of service.pids) await assertStopped(pid);
      await access(join(state, 'host.lock'));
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

test('a standalone crash leaves its profile and exclusive lock intact', { timeout: 6000 }, async (t) => {
  const { state, run, serve, config } = await fixture(t);
  const profile = join(state, 'chromium-profile');
  const binding = join(state, 'host-profile.json');
  await mkdir(profile);
  await writeFile(binding, 'durable identity');
  await writeFile(join(profile, 'grants'), 'active and revoked grants');
  const service = await serve();
  try {
    assert.equal(await run('serve', config).exited, 1);
    service.child.kill('SIGKILL');
    await service.exited;
    assert.equal(await run('serve', config).exited, 1);
    assert.equal(await readFile(binding, 'utf8'), 'durable identity');
    assert.equal(await readFile(join(profile, 'grants'), 'utf8'), 'active and revoked grants');
    await access(join(state, 'host.lock'));
  } finally {
    killTree(service.pids[0]);
    for (const pid of service.pids) await assertStopped(pid);
  }
});

// Opt in on a disposable systemd 255 / cgroup v2 host with root and an existing nobody user.
// The transient unit uses dummy processes and writable local temporary state; it installs nothing.
test('systemd restarts only after containing a crashed supervisor and its descendants',
  { skip: process.platform !== 'linux' || process.env.DSDWEB_TEST_SYSTEMD_CRASH !== '1', timeout: 15_000 }, async (t) => {
    const exec = promisify(execFile);
    const systemctl = (...args) => exec('/usr/bin/systemctl', args, { timeout: 4000 });
    const root = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-crash-'));
    const unit = `${root.split('/').at(-1)}.service`;
    const { state, config, entry, run, cleanup } = await fixture(t, { rootDir: root });
    const binding = join(state, 'host-profile.json');
    const profile = join(state, 'chromium-profile');
    await mkdir(profile);
    await writeFile(binding, 'durable identity');
    await writeFile(join(profile, 'grants'), 'active and revoked grants');
    await exec('/usr/bin/chown', ['-R', 'nobody:nogroup', root]);
    await exec('/usr/bin/systemd-run', ['--collect', '--quiet', `--unit=${unit}`, '--uid=nobody',
      '--property=Type=exec', '--property=NoNewPrivileges=yes', '--property=KillMode=mixed',
      '--property=Restart=on-failure', '--property=RestartSec=1s', '--property=TimeoutStopSec=3s',
      '--setenv=TEST_DETACHED_BROWSER=1',
      process.execPath, entry, 'serve', config]);
    cleanup.push(() => systemctl('stop', unit).catch((error) => { if (error.code !== 5) throw error; }));
    const pids = join(state, 'pids');
    const previous = (await readEventually(pids)).split(' ').map(Number);
    const lock = join(state, 'host.lock');
    const owner = await readFile(lock, 'utf8');
    assert.match(owner, /\/system\.slice\/dsdweb-crash-/);
    await assert.rejects(exec('/usr/sbin/runuser', ['-u', 'nobody', '--', process.execPath, entry, 'serve', config]),
      { code: 1, stderr: /Host lock is held/ });
    assert.equal(await readFile(lock, 'utf8'), owner);
    await writeFile(join(state, 'invite.key'), 'temporary export');
    await rm(pids);
    const staleStop = await open(lock, 'r+');
    try {
      await systemctl('kill', '--kill-whom=main', '--signal=SIGKILL', unit);
      const next = (await readEventually(pids)).split(' ').map(Number);
      assert.notEqual(next[0], previous[0]);
      await staleStop.write('11', 0);
      await sleep(200);
      assert.equal(await readFile(lock, 'utf8'), owner);
      process.kill(next[0], 0);
    } finally {
      await staleStop.close();
    }
    for (const pid of previous) await assertStopped(pid);
    await assert.rejects(access(join(state, 'invite.key')), { code: 'ENOENT' });
    assert.equal(await readFile(binding, 'utf8'), 'durable identity');
    assert.equal(await readFile(join(profile, 'grants'), 'utf8'), 'active and revoked grants');
    assert.equal(await run('stop', state).exited, 0);
  });
