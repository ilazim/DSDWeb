// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const program = process.env.DSDWEB_RECEIVER_JOB_EXE;
const enabled = process.platform === 'win32' && !!program;
const mockLauncher = String.raw`
  import { spawn } from 'node:child_process';
  import { once } from 'node:events';
  import { readFile, writeFile } from 'node:fs/promises';
  import { join } from 'node:path';
  import { setTimeout as sleep } from 'node:timers/promises';
  const [verb, target] = process.argv.slice(2);
  const state = verb === 'serve' ? JSON.parse(await readFile(target, 'utf8')).state : target;
  const file = (name) => join(state, name);
  const send = (name, value) => writeFile(file(name), String(value) + '\n');
  const read = async (name) => (await readFile(file(name), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  }))?.split('\n', 1)[0];
  if (verb === 'stop') {
    await send('request', 'stop');
    for (let i = 0; i < 100; i++) {
      if (await read('clean')) process.exit(0);
      await sleep(25);
    }
    process.exit(1);
  }
  if (verb === 'grandchild') {
    await send('grandchild', process.pid);
    setInterval(() => {}, 1000);
  } else {
    const child = spawn(process.execPath, [process.argv[1], 'grandchild', state], {
      detached: true, windowsHide: true, stdio: 'ignore',
    });
    const done = once(child, 'exit');
    await send('supervisor', process.pid);
    while (!await read('request')) await sleep(25);
    if (await read('request') === 'crash') process.exit(81);
    child.kill();
    await done;
    await send('clean', 'yes');
  }
`;

async function readEventually(path) {
  for (let i = 0; i < 100; i++) {
    const value = await readFile(path, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (value?.endsWith('\n')) return value.trim();
    await sleep(25);
  }
  assert.fail(`Fixture did not write ${path}`);
}

async function assertStopped(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await sleep(25);
  }
  assert.fail(`Fixture process ${pid} is still running`);
}

async function fixture(t) {
  const root = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb job '));
  const launcher = join(root, 'mock launcher.mjs');
  const lock = join(root, 'host.lock');
  const profile = join(root, 'durable-profile');
  const config = join(root, 'mock config.json');
  await writeFile(launcher, mockLauncher);
  await writeFile(lock, 'existing lock and identity binding');
  await writeFile(profile, 'current identity and grants');
  await writeFile(config, JSON.stringify({ state: root }));
  const owner = spawn(resolve(program), ['--no-window', process.execPath, launcher, config, root], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errors = [];
  owner.stderr.on('data', (data) => errors.push(data.toString()));
  const closed = once(owner, 'close');
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    await closed;
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const fixtureFailed = closed.then(() => assert.fail(`Wrapper exited before the mock tree was ready: ${errors.join('')}`));
  const tree = await Promise.race([fixtureFailed,
    Promise.all(['supervisor', 'grandchild'].map(async (name) => Number(await readEventually(join(root, name))))),
  ]);
  assert(tree.every((pid) => Number.isSafeInteger(pid) && pid > 0));
  return { owner, tree, closed, errors, lock, profile, root, launcher };
}

for (const scenario of ['owner termination', 'supervisor crash', 'normal mailbox stop']) {
  test(`Win32 Job Object: ${scenario}`, { skip: !enabled, timeout: 7000 }, async (t) => {
    const { owner, tree, closed, errors, lock, profile, root, launcher } = await fixture(t);
    if (scenario === 'owner termination') {
      assert(owner.kill('SIGKILL'));
    } else if (scenario === 'supervisor crash') {
      await writeFile(join(root, 'request'), 'crash\n');
    } else {
      const stop = spawn(process.execPath, [launcher, 'stop', root], { windowsHide: true, stdio: 'ignore' });
      assert.equal((await once(stop, 'exit'))[0], 0);
    }
    const [code] = await closed;
    if (scenario === 'supervisor crash') {
      assert.equal(code, 124, errors.join(''));
      assert.match(errors.join(''), /zero active processes/);
    }
    if (scenario === 'normal mailbox stop') assert.equal(code, 0, errors.join(''));
    await Promise.all(tree.map(assertStopped));
    assert.equal(await readFile(lock, 'utf8'), 'existing lock and identity binding');
    assert.equal(await readFile(profile, 'utf8'), 'current identity and grants');
  });
}
