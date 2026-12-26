// SPDX-License-Identifier: GPL-3.0-or-later
import { ECDH } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { httpsOrigin } from './host-network';
import { checkWindowsAcl, HostedMailboxError, hostedHostKey, hostedReceiverId, openHostedRegistration } from './hosted-mailbox';

export interface ProvisionedReceiver {
  receiverId: string;
  hostKey: string;
}

const messages = {
  configuration: 'Invalid hosted provisioning configuration.',
  profile: 'Use the matching private, initialized headless receiver profile.',
  locked: 'Stop the receiver and confirm its state lock is free before provisioning.',
  conflict: 'The hosted registration does not match the requested receiver name, identity or ID.',
  unconfirmed: 'The registration could not be confirmed. Check the same project, profile and credential before retrying.',
} as const;

export class ProvisionHostedError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'ProvisionHostedError';
  }
}

const provisionKeys = new Set(['projectOrigin', 'publishableKey', 'ownerCredentialFile', 'receiverName']);
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
const privateOnUnix = (info: BigIntStats) => !process.geteuid
  || (info.uid === BigInt(process.geteuid()) && (info.mode & 0o077n) === 0n);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pathText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !controls.test(value);
}

function receiverName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && [...value].length <= 64
    && value.trim() === value && value.length > 0 && !controls.test(value);
}

function receiverId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && hostedReceiverId.test(value);
}

function validateHostKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 87 || !hostedHostKey.test(value)) return false;
  try {
    ECDH.convertKey(Buffer.from(value, 'base64url'), 'prime256v1', undefined, undefined, 'uncompressed');
    return true;
  } catch { return false; }
}

function within(folder: string, path: string) {
  const child = relative(folder, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

async function readJson(path: string, limit: number, code: 'configuration' | 'profile') {
  const checked = (file: BigIntStats) => file.isFile() && file.nlink === 1n && file.size <= BigInt(limit) && privateOnUnix(file);
  try {
    const before = await lstat(path, { bigint: true });
    if (!checked(before)) throw new ProvisionHostedError(code);
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await file.stat({ bigint: true });
      if (!checked(opened) || opened.dev !== before.dev || opened.ino !== before.ino) throw new ProvisionHostedError(code);
      if (process.platform === 'win32') await checkWindowsAcl(path);
      const current = await lstat(path, { bigint: true });
      if (!checked(current) || current.dev !== opened.dev || current.ino !== opened.ino) throw new ProvisionHostedError(code);
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== Number(opened.size)) throw new ProvisionHostedError(code);
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
      if (!isRecord(value)) throw new ProvisionHostedError(code);
      return value;
    } finally { await file.close(); }
  } catch { throw new ProvisionHostedError(code); }
}

async function privateDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || !privateOnUnix(info)) throw new ProvisionHostedError('profile');
  if (process.platform === 'win32') await checkWindowsAcl(path);
  return realpath(path);
}

async function readSetup(hostConfigPath: string, setupPath: string, webRoot: string) {
  try {
    const hostPath = resolve(hostConfigPath);
    const provisionPath = resolve(setupPath);
    const host = await readJson(hostPath, 16_384, 'configuration');
    const setup = await readJson(provisionPath, 8192, 'configuration');
    if (!pathText(host.state) || typeof host.admin !== 'string' || typeof host.endpoint !== 'string'
      || Object.keys(setup).some((key) => !provisionKeys.has(key))
      || typeof setup.projectOrigin !== 'string' || typeof setup.publishableKey !== 'string'
      || !pathText(setup.ownerCredentialFile) || !receiverName(setup.receiverName)) throw new ProvisionHostedError('configuration');
    const admin = httpsOrigin(host.admin, true).origin;
    const endpoint = httpsOrigin(host.endpoint).origin;
    if (admin === endpoint || [admin, endpoint].includes(setup.projectOrigin)) throw new ProvisionHostedError('configuration');
    const configuredState = resolve(dirname(hostPath), host.state);
    const ownerCredentialFile = resolve(dirname(provisionPath), setup.ownerCredentialFile);
    const canonicalCredential = await realpath(ownerCredentialFile).catch(() => { throw new HostedMailboxError('credential'); });
    const configuredWeb = resolve(webRoot);
    const publicRoot = await realpath(configuredWeb).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return configuredWeb;
      throw error;
    });
    const [canonicalHost, canonicalProvision] = await Promise.all([realpath(hostPath), realpath(provisionPath)]);
    if ([hostPath, provisionPath, canonicalHost, canonicalProvision, configuredState, ownerCredentialFile, canonicalCredential].some((path) =>
      within(publicRoot, path) || within(configuredWeb, path))) throw new ProvisionHostedError('configuration');
    const state = await privateDirectory(configuredState).catch(() => { throw new ProvisionHostedError('profile'); });
    if (within(publicRoot, state)) throw new ProvisionHostedError('configuration');
    const configured = host.hosted;
    let expected: ProvisionedReceiver | undefined;
    if (configured !== undefined) {
      if (!isRecord(configured) || !receiverId(configured.receiverId)
        || configured.projectOrigin !== setup.projectOrigin || configured.publishableKey !== setup.publishableKey
        || !pathText(configured.ownerCredentialFile) || !validateHostKey(configured.hostKey)
        || await realpath(resolve(dirname(hostPath), configured.ownerCredentialFile)).catch(() => undefined) !== canonicalCredential) {
        throw new ProvisionHostedError('conflict');
      }
      expected = { receiverId: configured.receiverId, hostKey: configured.hostKey };
    }
    return {
      admin, endpoint, state, expected, name: setup.receiverName,
      owner: { projectOrigin: setup.projectOrigin, publishableKey: setup.publishableKey, ownerCredentialFile },
    };
  } catch (error) {
    if (error instanceof ProvisionHostedError || error instanceof HostedMailboxError) throw error;
    throw new ProvisionHostedError('configuration');
  }
}

function checkedReceiver(value: unknown, hostKey: string, name: string, expectedId?: string): ProvisionedReceiver {
  if (!isRecord(value) || value.host_key !== hostKey || value.name !== name
    || !receiverId(value.id) || (expectedId !== undefined && value.id !== expectedId)) throw new ProvisionHostedError('conflict');
  return { receiverId: value.id, hostKey };
}

/** Operator-only. No local settings, credential or browser data is created or overwritten. */
export async function provisionHostedReceiver(hostConfigPath: string, setupPath: string,
  options: { webRoot: string; signal?: AbortSignal; transport?: typeof fetch }): Promise<ProvisionedReceiver> {
  const { admin, endpoint, state, expected, owner, name } = await readSetup(hostConfigPath, setupPath, options.webRoot);
  const requireStopped = async () => {
    // host.lock is also a stop mailbox. Never create or write it from the provisioner.
    if (await lstat(join(state, 'host.lock')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
      throw new ProvisionHostedError('locked');
    }
  };
  await requireStopped();
  const profile = await readJson(join(state, 'host-profile.json'), 4096, 'profile');
  const hostKey = profile.key;
  if (profile.version !== 1 || profile.admin !== admin || profile.endpoint !== endpoint || !validateHostKey(hostKey)) {
    throw new ProvisionHostedError('profile');
  }
  await privateDirectory(join(state, 'chromium-profile')).catch(() => { throw new ProvisionHostedError('profile'); });
  if (expected && expected.hostKey !== hostKey) throw new ProvisionHostedError('conflict');
  const registration = await openHostedRegistration(owner, hostKey, options.transport);
  const existing = await registration.receiver(options.signal);
  if (existing !== undefined) return checkedReceiver(existing, hostKey, name, expected?.receiverId);
  if (expected) throw new ProvisionHostedError('conflict');

  await requireStopped();
  // A rejected or lost response may follow a committed registration. Never send a second write.
  let registered: unknown;
  try {
    registered = await registration.register(name, options.signal);
    if (registered == null) throw new HostedMailboxError('invalid-response');
  } catch (error) {
    if (error instanceof HostedMailboxError && (error.code === 'aborted' || error.code === 'denied' || error.code === 'invalid-argument')) throw error;
    const recovered = await registration.receiver(options.signal).catch(() => { throw new ProvisionHostedError('unconfirmed'); });
    if (recovered === undefined) throw new ProvisionHostedError('unconfirmed');
    return checkedReceiver(recovered, hostKey, name);
  }
  return checkedReceiver(registered, hostKey, name);
}

async function main(args: string[]) {
  if (args.length !== 2) {
    process.stderr.write('Usage: node provision-hosted.mjs <host.json> <provision.json>\n');
    process.exitCode = 2;
    return;
  }
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const receiver = await provisionHostedReceiver(args[0]!, args[1]!, {
      webRoot: fileURLToPath(new URL('./web/', import.meta.url)), signal: stop.signal,
    });
    process.stdout.write(`${JSON.stringify(receiver)}\n`);
  } catch (error) {
    const message = error instanceof ProvisionHostedError || error instanceof HostedMailboxError
      ? error.message : 'Hosted receiver provisioning failed.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

// A bundled test also has import.meta.main. Only the designated CLI entry runs the command.
if (import.meta.main && /^provision-hosted\.(?:mjs|ts)$/.test(basename(fileURLToPath(import.meta.url)))) {
  await main(process.argv.slice(2));
}
