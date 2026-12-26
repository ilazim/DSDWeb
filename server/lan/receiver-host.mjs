// SPDX-License-Identifier: GPL-3.0-or-later

import { spawn, spawnSync } from 'node:child_process';
import { access, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = dirname(fileURLToPath(import.meta.url));
const bin = (name) => join(root, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
const paths = {
  bridge: bin('dsdweb-bridge'), runner: bin('dsdweb-headless'),
  app: join(root, 'web'), host: join(root, 'host-runner.mjs'),
};
const verbs = ['issue', 'issue-audio', 'counts', 'replay', 'receive', 'revoke', 'stop'];
const stateFiles = ['ready', 'invite.key', ...verbs.flatMap((verb) =>
  ['request', 'pending', 'done', 'lock'].map((suffix) => `${verb}.${suffix}`))];
const shutdownTimeout = 15_000;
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
  const ready = join(state, 'ready');
  const request = join(state, `${verb}.request`);
  if (verb === 'stop') {
    if (await exists(join(state, 'host.lock'))) {
      await writeFile(request, '', { mode: 0o600 });
      await waitFor(async () => await exists(join(state, 'host.lock')) ? undefined : true, shutdownTimeout);
    }
    return;
  }
  const action = (await readFile(ready, 'utf8')).trim();
  const receiverAction = verb === 'replay' || verb === 'receive';
  if (receiverAction && verb !== action) throw new Error('This host is configured for a different receiver action.');
  const result = join(state, `${verb}.done`);
  const lock = join(state, `${verb}.lock`);
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    await access(ready);
    if (await exists(result)) throw new Error('A result from the last operation is still waiting.');
    await writeFile(request, '', { flag: 'wx', mode: 0o600 });
    const response = await waitFor(async () => {
      const reply = await readFile(result, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (reply === undefined) await access(ready);
      return reply;
    }, receiverAction ? Infinity : 20_000);
    await unlink(result);
    if (response === 'false') throw new Error('The requested invite cannot be issued in the current host state.');
    if (receiverAction) {
      if (!JSON.parse(response).ok) throw new Error('Receiver operation failed.');
      console.log('Receiver operation finished.');
    }
    if (verb === 'counts') console.log(response);
    if (verb === 'issue' || verb === 'issue-audio') console.log('Private invite ready in the state directory.');
  } finally {
    await unlink(lock).catch(() => undefined);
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

async function serve(file) {
  const settings = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  const clearAudio = settings.clearAudio === undefined ? false : settings.clearAudio;
  const fromConfig = (name) => resolve(dirname(file), settings[name]);
  const app = await realpath(paths.app);
  const state = await realpath(fromConfig('state'));
  if (process.platform !== 'win32' && ((await stat(state)).mode & 0o077)) throw new Error('Use a mode-0700 state directory.');
  const cert = await realpath(fromConfig('adminCertificate'));
  const key = await realpath(fromConfig('adminKey'));
  const config = await realpath(fromConfig('receiverConfig'));
  const tls = settings.bind ? await Promise.all(['certificate', 'key', 'ca'].map((name) => settings[name]
    ? realpath(fromConfig(name)) : undefined)) : [];
  if ([await realpath(file), state, cert, key, config, ...tls.filter(Boolean)].some((path) => fileInsideApp(path, app))) {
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
  const args = [paths.host, paths.bridge, paths.runner, config, app, root, state, cert, key, pin,
    settings.endpoint, settings.admin, '-', clearAudio ? '--clear-pcm' : '--telemetry', settings.action,
    '-', '', '', settings.bind ?? '', lanCert ?? '', lanKey ?? '', ca ?? ''];
  const env = { ...process.env, DSDWEB_PACKAGED_HOST: '1' };
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = [join(root, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  for (const name of ['DEBUG', 'DEBUG_FILE', 'NODE_DEBUG', 'PWDEBUG', 'SSLKEYLOGFILE']) delete env[name];
  const lock = join(state, 'host.lock');
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const name of stateFiles) {
      if (await exists(join(state, name))) throw new Error('Use a fresh private state directory.');
    }
  } catch (error) {
    await unlink(lock);
    throw error;
  }
  const child = spawn(process.execPath, args, { cwd: state, env, windowsHide: true,
    detached: process.platform === 'linux', stdio: ['ignore', 'ignore', 'inherit'] });
  let stopRequested = false;
  let watchdog;
  const stop = () => {
    if (stopRequested || child.exitCode !== null) return;
    stopRequested = true;
    void writeFile(join(state, 'stop.request'), '', { mode: 0o600 }).catch(() => child.kill('SIGTERM'));
    watchdog = setTimeout(() => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
      } else {
        // The Linux bridge and native receiver inherit the host's private process group.
        // The Playwright browser has its own group and exits when its control pipe closes.
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    }, 12_000);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const ended = new Promise((done) => {
    child.once('exit', (code) => done(code ?? 1));
    child.once('error', () => done(1));
  });
  const startup = new AbortController();
  try {
    const ready = join(state, 'ready');
    const running = await Promise.race([waitFor(async () => await exists(ready) ? true : undefined, 25_000, startup.signal), ended.then(() => false)]);
    if (!running) throw new Error('The HTTPS host did not start.');
    console.log('Headless HTTPS host ready.');
    process.exitCode = await ended;
  } finally {
    startup.abort();
    stop();
    await ended;
    clearTimeout(watchdog);
    for (const name of [...stateFiles, 'host.lock']) {
      await unlink(join(state, name)).catch(() => undefined);
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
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
