// SPDX-License-Identifier: GPL-3.0-or-later

import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { access, open, readFile, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = dirname(fileURLToPath(import.meta.url));
const bin = (name) => join(root, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
const paths = {
  bridge: bin('dsdweb-bridge'), runner: bin('dsdweb-headless'),
  app: join(root, 'web'), host: join(root, 'host-runner.mjs'),
};
const verbs = ['issue', 'issue-audio', 'issue-dual', 'issue-dual-audio', 'counts', 'routes', 'replay', 'receive', 'revoke', 'stop'];
const commands = [...verbs, 'receiver-counts'];
const sharedScratch = new Set(['ready', 'ready.pending', 'invite.key', 'invite.key.pending']);
const commandScratch = new Set(commands.flatMap((verb) =>
  ['request', 'pending', 'done', 'lock'].map((suffix) => `${verb}.${suffix}`)));
const runPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const shutdownGrace = 12_000;
const forceStopTimeout = 4000;
const shutdownTimeout = shutdownGrace + forceStopTimeout + 2000;
const usage = `Usage:
  node receiver-host.mjs serve <host.json>
  node receiver-host.mjs <${verbs.join('|')}> <state-directory>
The invite commands write invite.key in the private state directory. Read it into your clipboard without logging it.`;

function fileInsideApp(path, app) {
  const route = relative(app, path);
  return !route || (!isAbsolute(route) && route !== '..' && !route.startsWith(`..${sep}`));
}

async function waitFor(check, ms, signal) {
  const deadline = Date.now() + ms;
  do {
    const result = await check();
    if (result !== undefined) return result;
    await sleep(100, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error('The local host did not finish the operation.');
}

async function command(verb, state) {
  if (verb === 'stop') return requestStop(state);
  const ready = join(state, 'ready');
  const marker = await readFile(ready, 'utf8');
  const { action, run } = JSON.parse(marker);
  if (typeof run !== 'string' || !runPattern.test(run)) throw new Error('No active command mailbox.');
  const commandFile = (suffix) => join(state, `run-${run}.${verb}.${suffix}`);
  const receiverAction = verb === 'replay' || verb === 'receive';
  if (receiverAction && verb !== action) throw new Error('This host is configured for a different receiver action.');
  const result = commandFile('done');
  const lock = commandFile('lock');
  const checkRun = async () => {
    if (await readFile(ready, 'utf8') !== marker) throw new Error('The host instance has changed.');
  };
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    await checkRun();
    if (await exists(result)) throw new Error('A result from the last operation is still waiting.');
    await writeFile(commandFile('request'), '', { flag: 'wx', mode: 0o600 });
    const response = await waitFor(async () => {
      const reply = await readFile(result, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (reply === undefined) await checkRun();
      return reply;
    }, receiverAction ? Infinity : 20_000);
    await unlink(result);
    if (response === 'false') throw new Error('The requested invite cannot be issued in the current host state.');
    if (receiverAction) {
      if (!JSON.parse(response).ok) throw new Error('Receiver operation failed.');
      console.log('Receiver operation finished.');
    }
    if (verb === 'counts' || verb === 'routes') console.log(response);
    if (verb.startsWith('issue')) console.log('Private invite ready in the state directory.');
  } finally {
    await unlink(lock).catch(() => undefined);
  }
}

async function requestStop(state) {
  const path = join(state, 'host.lock');
  const lock = await open(path, 'r+').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!lock) return;
  try {
    // Mark this service's lock; the worker can consume stop.request before its parent sees it.
    await lock.write('1');
    const owner = await lock.stat({ bigint: true });
    await waitFor(async () => {
      const current = await stat(path, { bigint: true }).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!current || current.dev !== owner.dev || current.ino !== owner.ino) return true;
    }, shutdownTimeout);
  } finally {
    await lock.close();
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function removeScratch(state, run) {
  for (const name of await readdir(state)) {
    const [prefix, ...suffix] = name.split('.');
    const session = prefix.startsWith('run-') ? prefix.slice(4) : '';
    const sessionFile = runPattern.test(session) && commandScratch.has(suffix.join('.'));
    const owned = sharedScratch.has(name) || name === 'stop.request'
      || (run === undefined ? commandScratch.has(name) || sessionFile : sessionFile && run === session);
    if (!owned) continue;
    await unlink(join(state, name)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function serve(file) {
  const hostConfig = await realpath(file);
  const settings = JSON.parse((await readFile(hostConfig, 'utf8')).replace(/^\uFEFF/, ''));
  if (settings.hosted !== undefined && (settings.hosted === null || typeof settings.hosted !== 'object' || Array.isArray(settings.hosted))) {
    throw new Error('Invalid hosted receiver configuration.');
  }
  const clearAudio = settings.clearAudio === undefined ? false : settings.clearAudio;
  const fromConfig = (name) => resolve(dirname(hostConfig), settings[name]);
  const app = await realpath(paths.app);
  const state = await realpath(fromConfig('state'));
  const stateInfo = await stat(state);
  if (!stateInfo.isDirectory() || (process.getuid && (stateInfo.uid !== process.getuid() || (stateInfo.mode & 0o077)))) {
    throw new Error('Use a private state directory owned by the service account (mode 0700 on Linux).');
  }
  const cert = await realpath(fromConfig('adminCertificate'));
  const key = await realpath(fromConfig('adminKey'));
  const config = await realpath(fromConfig('receiverConfig'));
  const tls = settings.bind ? await Promise.all(['certificate', 'key', 'ca'].map((name) => settings[name]
    ? realpath(fromConfig(name)) : undefined)) : [];
  if ([hostConfig, state, cert, key, config, ...tls.filter(Boolean)].some((path) => fileInsideApp(path, app))) {
    throw new Error('Keep private state, configuration and TLS files outside the app directory.');
  }
  const [lanCert, lanKey, ca] = tls;
  if ((!settings.bind && (settings.certificate || settings.key || settings.ca)) || (settings.bind && (!lanCert || !lanKey))) {
    throw new Error('Explicit LAN binding needs its own certificate and key.');
  }
  if (!['replay', 'receive'].includes(settings.action) || typeof clearAudio !== 'boolean') {
    throw new Error('Choose replay or receive; clearAudio must be true or false if supplied.');
  }
  const fingerprint = new X509Certificate(await readFile(cert)).publicKey.export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(fingerprint).digest('base64');
  const run = randomUUID();
  const args = [paths.host, paths.bridge, paths.runner, config, app, root, state, cert, key, pin,
    settings.endpoint, settings.admin, join(state, 'chromium-profile'), clearAudio ? '--clear-pcm' : '--telemetry', settings.action,
    '-', '', '', settings.bind ?? '', lanCert ?? '', lanKey ?? '', ca ?? '', run, settings.hosted === undefined ? '' : hostConfig];
  const env = { ...process.env, DSDWEB_PACKAGED_HOST: '1' };
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = [join(root, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  for (const name of ['DEBUG', 'DEBUG_FILE', 'NODE_DEBUG', 'PWDEBUG', 'SSLKEYLOGFILE']) delete env[name];
  await supervise(args, env, state, run);
}

async function supervise(args, env, state, run) {
  const lockPath = join(state, 'host.lock');
  const stopRequest = join(state, 'stop.request');
  let lock;
  let mailbox;
  let child;
  let stopRequested = false;
  let watchdog;
  let forceStop;
  let relayStop;
  const killGroup = () => {
    // Bridge and native receiver inherit this Linux process group. Chromium exits when its pipe closes.
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) {
      if (error.code !== 'ESRCH') console.error('Could not terminate the scoped host process group.');
    }
  };
  const armStop = () => {
    if (stopRequested) return false;
    stopRequested = true;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return false;
    watchdog = setTimeout(() => {
      if (process.platform === 'linux') {
        killGroup();
      } else if (child.exitCode === null && child.signalCode === null) {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' });
        forceStop = new Promise((done) => {
          const timeout = setTimeout(() => killer.kill('SIGKILL'), forceStopTimeout);
          const collect = (code) => {
            clearTimeout(timeout);
            if (code !== 0) console.error('Could not terminate the scoped host process tree.');
            done();
          };
          killer.once('exit', collect);
          killer.once('error', () => collect(1));
        });
      }
    }, shutdownGrace);
    return true;
  };
  const stop = () => {
    // If the mailbox is unavailable, let the watchdog stop the entire tree.
    if (armStop()) relayStop = writeFile(stopRequest, '', { mode: 0o600 }).catch(() => undefined);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    lock = await open(lockPath, 'wx+', 0o600).catch((error) => {
      if (error.code === 'EEXIST') console.error('Host lock is held. For a stale lock, verify the prior service and children are stopped before removing host.lock.');
      throw error;
    });
    // Keep the original refusal for an unmanaged stop marker on an unbound
    // directory. A configured profile can retire prior-instance scratch.
    if (await exists(stopRequest) && !(await exists(join(state, 'host-profile.json')))) {
      throw new Error('Unexpected stop marker in an unbound state directory.');
    }
    await removeScratch(state);
    if ((await lock.stat()).size || await exists(stopRequest) || stopRequested) {
      await unlink(stopRequest).catch(() => undefined);
      return;
    }

    // Watch direct mailbox stops too; a change or removal still counts if the worker took it.
    mailbox = watch(state, { persistent: false }, (_event, name) => {
      if (name === 'stop.request') armStop();
    });
    mailbox.on('error', stop);
    child = spawn(process.execPath, args, { cwd: state, env, windowsHide: true,
      detached: process.platform === 'linux', stdio: ['ignore', 'ignore', 'inherit'] });
    const ended = new Promise((done) => {
      child.once('exit', (code) => done(code ?? 1));
      child.once('error', () => done(1));
    });
    const lifetime = new AbortController();
    const localStop = waitFor(async () => {
      if ((await lock.stat()).size) stop();
      else if (await exists(stopRequest)) armStop();
      return stopRequested ? true : undefined;
    }, Infinity, lifetime.signal).catch(() => { if (!lifetime.signal.aborted) stop(); });
    try {
      const ready = join(state, 'ready');
      const running = await Promise.race([
        waitFor(async () => await exists(ready) ? true : undefined, 25_000, lifetime.signal), ended.then(() => false),
      ]);
      if (!running && !stopRequested) throw new Error('The HTTPS host did not start.');
      if (running && !stopRequested) console.log('Headless HTTPS host ready.');
      process.exitCode = await ended;
    } finally {
      lifetime.abort();
      stop();
      await Promise.all([ended, localStop, relayStop]);
      clearTimeout(watchdog);
      await forceStop;
      if (process.platform === 'linux' && child.pid) {
        // An exited worker can still have descendants in its private group.
        killGroup();
      }
      await removeScratch(state, run);
    }
  } finally {
    mailbox?.close();
    try {
      if (lock) {
        await lock.close();
        await unlink(lockPath);
      }
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}

const [verb, arg, ...extra] = process.argv.slice(2);
if (!verb || verb === '--help') console.log(usage);
else if (!arg || extra.length || (verb !== 'serve' && !verbs.includes(verb))) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    if (verb === 'serve') await serve(resolve(arg));
    else await command(verb, resolve(arg));
  } catch {
    console.error('Headless host operation failed. Check the host configuration, private state directory, TLS inputs and browser installation.');
    process.exitCode = 1;
  }
}
