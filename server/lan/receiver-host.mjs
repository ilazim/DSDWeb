// SPDX-License-Identifier: GPL-3.0-or-later

import { execFile, spawn } from 'node:child_process';
import { constants, watch } from 'node:fs';
import { access, link, lstat, open, readFile, readdir, realpath, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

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
// Byte zero also stops supervisors from before the ownership record was added.
const stopOffset = 1;
const failureOffset = 2;
const ownerOffset = 3;
const exec = promisify(execFile);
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
    await lock.write('11', 0);
    const owner = await lock.stat({ bigint: true });
    const byte = Buffer.alloc(1);
    await waitFor(async () => {
      if ((await lock.read(byte, 0, 1, failureOffset)).bytesRead && byte[0] === 0x21) {
        throw new Error('The host process tree could not be confirmed stopped.');
      }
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

async function systemdOwner() {
  if (process.platform !== 'linux' || process.getuid() === 0) return;
  try {
    const membership = (await readFile('/proc/self/cgroup', 'utf8')).trim();
    const group = /^0::(\/system\.slice\/([a-zA-Z0-9_.@-]+\.service))$/.exec(membership);
    if (!group || (await statfs('/sys/fs/cgroup')).type !== 0x63677270) return; // cgroup v2
    const [, controlGroup, unit] = group;
    const directory = join('/sys/fs/cgroup', controlGroup);
    const { stdout } = await exec('/usr/bin/systemctl', ['show',
      '--property=MainPID,ControlGroup,Delegate,KillMode,SendSIGKILL,NoNewPrivileges', unit],
      { timeout: 2000 });
    const properties = new Map(stdout.trim().split('\n').map((line) => line.split('=')));
    if (properties.get('MainPID') !== String(process.pid) || properties.get('ControlGroup') !== controlGroup
      || properties.get('Delegate') !== 'no' || properties.get('SendSIGKILL') !== 'yes' || properties.get('NoNewPrivileges') !== 'yes'
      || !['mixed', 'control-group'].includes(properties.get('KillMode'))) return;
    const machine = (await readFile('/etc/machine-id', 'utf8')).trim();
    if (!/^[a-f0-9]{32}$/.test(machine)) return;
    return { directory, record: { version: 1, machine, controlGroup } };
  } catch {
    // Ordinary foreground operation is still available without recovery support.
  }
}

async function acquireGuard(state) {
  // The stable inode is never unlinked. flock locks the parent's inherited open file description.
  const guard = await open(join(state, 'host.guard'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await guard.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077)) {
      throw new Error('Use a private supervisor guard file.');
    }
    await new Promise((done, fail) => {
      const flock = spawn('/usr/bin/flock', ['--nonblock', '--exclusive', '3'], { stdio: ['ignore', 'ignore', 'ignore', guard.fd] });
      const timeout = setTimeout(() => flock.kill(), 2000);
      flock.once('error', (error) => { clearTimeout(timeout); fail(error); });
      flock.once('exit', (code) => {
        clearTimeout(timeout);
        if (code === 0) done();
        else fail(new Error('The supervisor guard is held or unavailable.'));
      });
    });
    return guard;
  } catch (error) {
    await guard.close();
    throw error;
  }
}

async function recoverLock(path, { directory, record }) {
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 1024) return false;
  const contents = await readFile(path, 'utf8');
  // Stop requests and shutdown failure occupy separate bytes from the owner record.
  if (!/^[\x001]{2}[\x00!]/.test(contents) || contents.slice(ownerOffset) !== JSON.stringify(record)) return false;
  if (!await aloneInCgroup(directory)) return false;
  await unlink(path);
  return true;
}

async function aloneInCgroup(directory) {
  const [cgroup, members] = await Promise.all([
    readFile(join(directory, 'cgroup.stat'), 'utf8'), readFile(join(directory, 'cgroup.procs'), 'utf8'),
  ]);
  return /^nr_descendants 0$/m.test(cgroup) && members.trim().split('\n').every((pid) => pid === String(process.pid));
}

async function openHostLock(path, owner, run) {
  if (!owner) return open(path, 'wx+', 0o600);
  const pending = join(dirname(path), `run-${run}.stop.pending`);
  const lock = await open(pending, 'wx+', 0o600);
  let published = false;
  try {
    await lock.writeFile(`\0\0\0${JSON.stringify(owner.record)}`);
    await lock.sync();
    // Publish the complete record atomically without replacing an active supervisor's inode.
    try {
      await link(pending, path);
    } catch (error) {
      if (error.code !== 'EEXIST' || !await recoverLock(path, owner)) throw error;
      await link(pending, path);
    }
    published = true;
    return lock;
  } finally {
    await unlink(pending).catch(() => undefined);
    if (!published) await lock.close();
  }
}

async function serve(file) {
  const hostConfig = await realpath(file);
  const settings = JSON.parse((await readFile(hostConfig, 'utf8')).replace(/^\uFEFF/, ''));
  const { browserChannel } = settings;
  if (browserChannel !== undefined && (process.platform !== 'linux' || browserChannel !== 'chromium')) {
    console.error('browserChannel may only be set to "chromium" on Linux.');
    process.exitCode = 1;
    return;
  }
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
    '-', '', '', settings.bind ?? '', lanCert ?? '', lanKey ?? '', ca ?? '', run, settings.hosted === undefined ? '' : hostConfig,
    browserChannel ?? ''];
  const env = { ...process.env, DSDWEB_PACKAGED_HOST: '1' };
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = [join(root, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  for (const name of ['DEBUG', 'DEBUG_FILE', 'NODE_DEBUG', 'PWDEBUG', 'SSLKEYLOGFILE']) delete env[name];
  await supervise(args, env, state, run);
}

async function supervise(args, env, state, run) {
  const lockPath = join(state, 'host.lock');
  const stopRequest = join(state, 'stop.request');
  const stopByte = Buffer.alloc(1);
  const stopMarked = async () => {
    const { bytesRead } = await lock.read(stopByte, 0, 1, stopOffset);
    return (bytesRead === 1 && stopByte[0] === 0x31) || (!bytesRead && (await lock.stat()).size === 1);
  };
  let guard;
  let lock;
  let mailbox;
  let child;
  let stopRequested = false;
  let watchdog;
  let forceStop;
  let relayStop;
  let cleanExit = false;
  const killGroup = () => {
    // Bridge and native receiver inherit this Linux process group. Chromium exits when its pipe closes.
    // Signal only while our own child is still running; after exit its PID could be reused.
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
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'linux') {
        killGroup();
      } else {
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
    const owner = await systemdOwner();
    if (owner) guard = await acquireGuard(state);
    try {
      lock = await openHostLock(lockPath, owner, run);
    } catch (error) {
      if (error.code === 'EEXIST') {
        console.error('Host lock is held. Verify the prior service and all children have stopped before removing a stale host.lock.');
      }
      throw error;
    }
    // Keep the original refusal for an unmanaged stop marker on an unbound
    // directory. A configured profile can retire prior-instance scratch.
    if (await exists(stopRequest) && !(await exists(join(state, 'host-profile.json')))) {
      throw new Error('Unexpected stop marker in an unbound state directory.');
    }
    await removeScratch(state);
    if (await stopMarked() || await exists(stopRequest) || stopRequested) {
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
      child.once('exit', (code) => {
        // A forced or abnormal exit cannot confirm that descendants finished cleanup.
        cleanExit = code === 0 && !forceStop;
        done(code ?? 1);
      });
      child.once('error', () => done(1));
    });
    const lifetime = new AbortController();
    const localStop = waitFor(async () => {
      if (await stopMarked()) stop();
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
      if (cleanExit && owner) cleanExit = await aloneInCgroup(owner.directory).catch(() => false);
      if (child.pid && !cleanExit) {
        // Keep the ownership record and signal failure to a waiting stop client.
        await lock.write('!', failureOffset);
        console.error('Host worker did not shut down cleanly; retaining its lock until the previous process tree is stopped.');
        process.exitCode = 1;
      } else {
        await removeScratch(state, run);
      }
    }
  } finally {
    mailbox?.close();
    try {
      if (lock) {
        await lock.close();
        if (!child?.pid || cleanExit) await unlink(lockPath);
      }
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      await guard?.close();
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
