// SPDX-License-Identifier: GPL-3.0-or-later
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { createDeviceHost, createReceiverMailbox, createSyncClient } from '../../packages/sync/src/index';
import { maxSignalText } from '../../packages/remote/src/signaling';

export interface HostedOwnerConfig {
  projectOrigin: string;
  publishableKey: string;
  /** Absolute path to a private file provisioned outside all served directories. */
  ownerCredentialFile: string;
}

export interface HostedMailboxConfig extends HostedOwnerConfig {
  receiverId: string;
}

export interface DirectHostedOffer {
  id: string;
  invite_digest: string;
  relay: false;
  offer: string;
}

export interface HostedMailbox {
  /** Verify that the existing registration matches both the pinned host key and the receiver ID. */
  ready(signal?: AbortSignal): Promise<boolean>;
  publish(digest: string, expires: number | null, signal?: AbortSignal): Promise<boolean>;
  revoke(digest: string, signal?: AbortSignal): Promise<void>;
  takeOffers(signal?: AbortSignal, limit?: number): Promise<DirectHostedOffer[]>;
  active(id: string, digest: string, signal?: AbortSignal): Promise<boolean>;
  answered(id: string, digest: string, signal?: AbortSignal): Promise<boolean>;
  finish(id: string, digest: string, answer: string | null, memberScope: string | null,
    expires: number | undefined, signal?: AbortSignal): Promise<boolean>;
}

const messages = {
  configuration: 'Invalid hosted mailbox configuration.',
  credential: 'The hosted mailbox credential must be a private regular file containing one owner credential.',
  'not-ready': 'The hosted receiver binding has not been verified.',
  'invalid-argument': 'Invalid hosted mailbox request.',
  'invalid-response': 'Invalid hosted mailbox response.',
  denied: 'The hosted mailbox refused the request.',
  unavailable: 'The hosted mailbox is unavailable.',
  aborted: 'The hosted mailbox request was cancelled.',
  timeout: 'The hosted mailbox request timed out.',
} as const;

export class HostedMailboxError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'HostedMailboxError';
  }
}

export const hostedReceiverId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const hostedHostKey = /^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/;
const digestPattern = /^[0-9a-f]{64}$/;
const offerPattern = /^dsdweb-pair1\.[A-Za-z0-9_-]+$/;
const answerPattern = /^dsdweb1\.[A-Za-z0-9_-]+$/;
const requestTimeout = 4000;
const maxBatch = 8;
const maxAttempts = 64;
const attemptLifetime = 65_000;
const maxResponseBytes = maxBatch * (maxSignalText + 256);
const maxExpiryMs = 31 * 86_400_000;
const mailboxRpcs = [
  'remote_host_receiver', 'remote_receiver_publish', 'remote_receiver_revoke', 'remote_receiver_take_offers',
  'remote_receiver_claim_active', 'remote_receiver_finish',
];
const registrationRpc = 'remote_host_register';
const registrationRpcs = ['remote_host_receiver', registrationRpc];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp, max = 128): value is string {
  return typeof value === 'string' && value.length <= max && pattern.exec(value)?.[0] === value;
}

function exactProjectOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 250) return false;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.origin === value;
}

function validateOwnerConfig(value: HostedOwnerConfig, hostKey: string) {
  if (!exactProjectOrigin(value.projectOrigin) || !matches(value.publishableKey, /^sb_publishable_[A-Za-z0-9_-]+$/)
    || typeof value.ownerCredentialFile !== 'string' || value.ownerCredentialFile.length > 4096
    || !isAbsolute(value.ownerCredentialFile) || /[\u0000-\u001f\u007f]/.test(value.ownerCredentialFile)
    || (process.platform === 'win32' && !/^[a-z]:[\\/][^:]+$/i.test(value.ownerCredentialFile))
    || !matches(hostKey, hostedHostKey, 87)) {
    throw new HostedMailboxError('configuration');
  }
}

export async function checkWindowsAcl(path: string) {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  // Node's Windows mode bits do not represent the file's ACL. The service user,
  // SYSTEM and local Administrators are the only principals allowed here.
  const script = `
    $ErrorActionPreference = 'Stop'
    $acl = Get-Acl -LiteralPath $env:DSDWEB_HOSTED_CREDENTIAL_FILE
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $allowed = @($sid, 'S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -notin $allowed) { exit 1 }
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
    }
  `;
  await promisify(execFile)(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, DSDWEB_HOSTED_CREDENTIAL_FILE: path }, windowsHide: true, timeout: requestTimeout, maxBuffer: 4096,
    });
}

async function readCredential(path: string): Promise<string> {
  // 43 base64url characters, an optional line ending, and one byte to detect overflow.
  const bytes = Buffer.alloc(46);
  try {
    const check = (info: BigIntStats) => {
      if (!info.isFile() || info.nlink !== 1n || info.size < 43n || info.size > 45n
        || (process.geteuid && (info.uid !== BigInt(process.geteuid()) || (info.mode & 0o077n) !== 0n))) {
        throw new HostedMailboxError('credential');
      }
    };
    const before = await lstat(path, { bigint: true });
    check(before);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      check(opened);
      if (opened.ino !== before.ino || opened.dev !== before.dev) throw new HostedMailboxError('credential');
      if (process.platform === 'win32') await checkWindowsAcl(path);
      const current = await lstat(path, { bigint: true });
      check(current);
      if (current.ino !== opened.ino || current.dev !== opened.dev) throw new HostedMailboxError('credential');
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const credential = /^([A-Za-z0-9_-]{43})(?:\r?\n)?$/.exec(bytes.subarray(0, length).toString('latin1'));
      if (!credential || credential[0].length !== length) throw new HostedMailboxError('credential');
      return credential[1]!;
    } finally { await handle.close(); }
  } catch { throw new HostedMailboxError('credential'); }
  finally { bytes.fill(0); }
}

async function boundedResponse(response: Response, requireBody: boolean): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => undefined);
        throw new HostedMailboxError('invalid-response');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (requireBody && !size) throw new HostedMailboxError('invalid-response');
  return new Response(Buffer.concat(chunks, size), { status: response.status, headers: response.headers });
}

interface RequestContext { signal: AbortSignal; failure?: 'denied' | 'invalid-response' | 'unavailable' }

function checkedBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new HostedMailboxError('invalid-response');
  return value;
}

function dateInRange(value: unknown): boolean {
  const now = Date.now();
  return typeof value === 'number' && Number.isSafeInteger(value) && value > now && value <= now + maxExpiryMs;
}

function checkedAttempt(id: unknown, digest: unknown) {
  if (!matches(id, hostedReceiverId, 36) || !matches(digest, digestPattern, 64)) throw new HostedMailboxError('invalid-argument');
}

async function openHostedSession(config: HostedOwnerConfig, hostKey: string, rpcs: readonly string[], transport: typeof fetch) {
  validateOwnerConfig(config, hostKey);
  const { projectOrigin, publishableKey, ownerCredentialFile } = config;
  const credential = await readCredential(ownerCredentialFile);
  const prefix = '/rest/v1/rpc/';
  const rpcPaths = new Set(rpcs.map((name) => prefix + name));
  const provisioning = rpcs.includes(registrationRpc);
  const requestContext = new AsyncLocalStorage<RequestContext>();
  const fetchRpc: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const context = requestContext.getStore();
    if (!context || init?.method !== 'POST' || url.origin !== projectOrigin || url.username || url.password || url.search || url.hash
      || !rpcPaths.has(url.pathname)) throw new HostedMailboxError('unavailable');
    // Device-host methods have no abort parameter. Bound their fetch the same way as the mailbox RPCs.
    const response = await transport(input, { ...init, signal: context.signal, redirect: 'error', credentials: 'omit' });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) context.failure = 'denied';
      else if (provisioning) context.failure ??= 'unavailable';
      void response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: response.status });
    }
    if (provisioning && (response.status !== 200 || !response.body)) {
      context.failure = 'invalid-response';
      throw new HostedMailboxError('invalid-response');
    }
    try { return await boundedResponse(response, provisioning); }
    catch (error) {
      if (error instanceof HostedMailboxError) context.failure ??= 'invalid-response';
      throw error;
    }
  };
  let client: ReturnType<typeof createSyncClient>;
  try {
    client = createSyncClient({ VITE_SUPABASE_URL: projectOrigin, VITE_SUPABASE_ANON_KEY: publishableKey }, {
      accessToken: async () => null,
      db: { retry: false },
      global: { fetch: fetchRpc },
    });
  } catch { throw new HostedMailboxError('configuration'); }
  if (!client) throw new HostedMailboxError('configuration');
  const owner = createDeviceHost(client, credential, hostKey);
  async function request<T>(caller: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = AbortSignal.timeout(requestTimeout);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    const context: RequestContext = { signal };
    try {
      signal.throwIfAborted();
      const result = await requestContext.run(context, () => call(signal));
      signal.throwIfAborted();
      if (context.failure) throw new HostedMailboxError(context.failure);
      return result;
    } catch (error) {
      if (caller?.aborted) throw new HostedMailboxError('aborted');
      if (timeout.aborted) throw new HostedMailboxError('timeout');
      if (context.failure) throw new HostedMailboxError(context.failure);
      if (error instanceof HostedMailboxError) throw error;
      throw new HostedMailboxError('unavailable');
    }
  }
  return {
    owner, request,
    mailbox: (id: string) => createReceiverMailbox(client).forHost(id, credential, hostKey),
    containsCredential: (value: string) => value.includes(credential),
  };
}

/** For explicit provisioning only. This session can only look up or register the supplied owner/key pair. */
export async function openHostedRegistration(config: HostedOwnerConfig, hostKey: string, transport: typeof fetch = globalThis.fetch) {
  const { owner, request, containsCredential } = await openHostedSession(config, hostKey, registrationRpcs, transport);
  return {
    receiver: (signal?: AbortSignal) => request(signal, () => owner.receiver()),
    register: async (name: string, signal?: AbortSignal) => {
      if (containsCredential(name)) throw new HostedMailboxError('invalid-argument');
      return request(signal, () => owner.register(name));
    },
  };
}

/** No registration, user auth, browser binding or TURN. The optional transport is trusted (e.g. an isolated test fixture). */
export async function openHostedMailbox(config: unknown, hostKey: string, transport: typeof fetch = globalThis.fetch): Promise<HostedMailbox> {
  if (!record(config) || !matches(config.receiverId, hostedReceiverId, 36) || typeof config.projectOrigin !== 'string'
    || typeof config.publishableKey !== 'string' || typeof config.ownerCredentialFile !== 'string'
    || Object.keys(config).some((key) => !['projectOrigin', 'receiverId', 'publishableKey', 'ownerCredentialFile'].includes(key))) {
    throw new HostedMailboxError('configuration');
  }
  const { receiverId, projectOrigin, publishableKey, ownerCredentialFile } = config;
  const session = await openHostedSession({ projectOrigin, publishableKey, ownerCredentialFile }, hostKey, mailboxRpcs, transport);
  const mailbox = session.mailbox(receiverId);
  let verified = false;
  let bindingCheck = 0;
  let taking = false;
  let revokeGeneration = 0;
  // The caller can only confirm or answer a direct attempt returned by this instance's poller.
  const direct = new Map<string, { digest: string; deadline: number }>();

  async function request<T>(caller: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try { return await session.request(caller, call); }
    catch (error) {
      if (error instanceof HostedMailboxError && error.code === 'denied') invalidateBinding();
      throw error;
    }
  }

  function invalidateBinding() {
    bindingCheck++;
    verified = false;
    direct.clear();
  }

  function requireReady() {
    if (!verified) throw new HostedMailboxError('not-ready');
  }

  function liveAttempt(id: string, digest: string): boolean {
    const attempt = direct.get(id);
    return !!attempt && attempt.digest === digest && attempt.deadline > performance.now();
  }

  async function claim(id: string, digest: string, answered: boolean, signal?: AbortSignal): Promise<boolean> {
    requireReady();
    checkedAttempt(id, digest);
    const attempt = direct.get(id);
    if (!attempt || !liveAttempt(id, digest)) return false;
    const confirmed = await request(signal, async (bounded) => checkedBoolean(await (answered ? mailbox.answered : mailbox.active)(id, digest, bounded)));
    const stillLive = verified && liveAttempt(id, digest);
    if (answered && direct.get(id) === attempt) direct.delete(id);
    return confirmed && stillLive;
  }

  const adapter: HostedMailbox = {
    async ready(signal) {
      const check = ++bindingCheck;
      const matchesBinding = await request(signal, async () => {
        const row = await session.owner.receiver();
        return row?.id === receiverId && row.host_key === hostKey;
      });
      if (check !== bindingCheck) return false;
      verified = matchesBinding;
      if (!verified) direct.clear();
      return matchesBinding;
    },
    async publish(digest, expires, signal) {
      requireReady();
      if (!matches(digest, digestPattern, 64) || (expires !== null && !dateInRange(expires))) throw new HostedMailboxError('invalid-argument');
      return request(signal, async (bounded) => checkedBoolean(await mailbox.publish(digest, expires, bounded)));
    },
    async revoke(digest, signal) {
      requireReady();
      if (!matches(digest, digestPattern, 64)) throw new HostedMailboxError('invalid-argument');
      revokeGeneration++;
      for (const [id, attempt] of direct) if (attempt.digest === digest) direct.delete(id);
      await request(signal, (bounded) => mailbox.revoke(digest, bounded));
    },
    async takeOffers(signal, limit = maxBatch) {
      requireReady();
      if (!Number.isInteger(limit) || limit < 0 || limit > maxBatch) throw new HostedMailboxError('invalid-argument');
      for (const [id, attempt] of direct) if (attempt.deadline <= performance.now()) direct.delete(id);
      const batch = Math.min(limit, maxAttempts - direct.size);
      if (!batch || taking) return [];
      const generation = revokeGeneration;
      const deadline = performance.now() + attemptLifetime;
      taking = true;
      try {
        return await request(signal, async (bounded) => {
          const rows: unknown = await mailbox.takeOffers(bounded, batch);
          if (!Array.isArray(rows) || rows.length > batch) throw new HostedMailboxError('invalid-response');
          const ids = new Set<string>();
          const offers = rows.map((row) => {
            if (!record(row) || !matches(row.id, hostedReceiverId, 36) || !matches(row.invite_digest, digestPattern, 64)
              || typeof row.relay !== 'boolean' || !matches(row.offer, offerPattern, maxSignalText)
              || session.containsCredential(row.invite_digest) || session.containsCredential(row.offer)
              || ids.has(row.id) || direct.has(row.id)) throw new HostedMailboxError('invalid-response');
            ids.add(row.id);
            return { id: row.id, invite_digest: row.invite_digest, relay: row.relay, offer: row.offer };
          });
          await Promise.all(offers.filter(({ relay }) => relay)
            .map(async ({ id, invite_digest }) => checkedBoolean(await mailbox.finish(id, invite_digest, null, null, undefined, bounded))));
          bounded.throwIfAborted();
          requireReady();
          if (generation !== revokeGeneration) return [];
          return offers.flatMap((offer) => {
            if (offer.relay) return [];
            direct.set(offer.id, { digest: offer.invite_digest, deadline });
            return [{ ...offer, relay: false as const }];
          });
        });
      } finally { taking = false; }
    },
    active: (id, digest, signal) => claim(id, digest, false, signal),
    answered: (id, digest, signal) => claim(id, digest, true, signal),
    async finish(id, digest, answer, memberScope, expires, signal) {
      requireReady();
      checkedAttempt(id, digest);
      if (answer === null ? memberScope !== null || expires !== undefined
        : !matches(answer, answerPattern, maxSignalText) || !matches(memberScope, digestPattern, 64)
          || (expires !== undefined && !dateInRange(expires))) throw new HostedMailboxError('invalid-argument');
      if (!liveAttempt(id, digest)) return false;
      const finished = await request(signal, async (bounded) => checkedBoolean(await mailbox.finish(id, digest, answer, memberScope, expires, bounded)));
      const stillLive = verified && liveAttempt(id, digest);
      if (finished && answer === null) direct.delete(id);
      return finished && stillLive;
    },
  };
  return Object.freeze(adapter);
}
