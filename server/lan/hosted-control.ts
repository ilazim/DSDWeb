// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { HostedMailbox, HostedMailboxConfig } from './hosted-mailbox';
import type { HostedReceiverOffer } from '../../packages/remote/src/hosted-signaling';

const isOrigin = (value: unknown): value is string => typeof value === 'string' && value.length <= 250
  && value.startsWith('https://') && URL.parse(value)?.origin === value;
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const isExpiry = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isStunList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 8
  && value.every((url) => typeof url === 'string' && url.length <= 250 && /^stuns?:[^\s]+$/.test(url));
const keys = new Set(['projectOrigin', 'receiverId', 'publishableKey', 'ownerCredentialFile', 'hostKey', 'guestOrigin', 'stunUrls']);

export interface HostedPageConfig { receiverId: string; binding: string; stunUrls?: string[] }

export async function readHostedConfig(file: string, app: string, endpoint: string, admin: string) {
  const { hosted } = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!hosted || typeof hosted !== 'object' || Object.keys(hosted).some((key) => !keys.has(key))) throw new Error('Invalid hosted receiver configuration.');
  const { projectOrigin, receiverId, publishableKey, ownerCredentialFile, hostKey, guestOrigin, stunUrls } = hosted as Record<string, unknown>;
  if (!isOrigin(projectOrigin) || !isId(receiverId)
    || typeof publishableKey !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]{1,113}$/.test(publishableKey)
    || typeof hostKey !== 'string' || !/^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/.test(hostKey)
    || typeof ownerCredentialFile !== 'string' || !/^[^\u0000-\u001f\u007f]{1,4096}$/.test(ownerCredentialFile)
    || (guestOrigin !== undefined && !isOrigin(guestOrigin)) || (stunUrls !== undefined && !isStunList(stunUrls))) {
    throw new Error('Invalid hosted receiver configuration.');
  }
  const path = resolve(dirname(file), ownerCredentialFile);
  const inside = (parent: string, child: string) => {
    const route = relative(parent, child);
    return !isAbsolute(route) && route !== '..' && !route.startsWith(`..${sep}`);
  };
  const canonical = await realpath(path);
  if (!(await lstat(path)).isFile() || inside(app, path) || inside(app, canonical)) {
    throw new Error('Use a private hosted credential file outside the web directory.');
  }
  if (guestOrigin && ([endpoint, admin, projectOrigin].includes(guestOrigin) || URL.parse(endpoint)?.hostname === '127.0.0.1')) {
    throw new Error('The existing HTTPS guest app requires a distinct origin and a reachable LAN endpoint.');
  }
  const service: HostedMailboxConfig = { projectOrigin, receiverId, publishableKey, ownerCredentialFile: canonical };
  const binding = createHash('sha256').update(JSON.stringify([projectOrigin, receiverId])).digest('hex');
  const page: HostedPageConfig = { receiverId, binding, stunUrls };
  return { service, page, hostKey, guestOrigin };
}

export type HostedCall =
  | ['takeOffers', number] | ['revoke', string] | ['publish', string, number]
  | ['active' | 'answered', string, string]
  | ['finish', string, string, string | null, string | null, number | null];
export type HostedReply = { ok: false } | { ok: true; value: boolean | readonly HostedReceiverOffer[] | null };

export function fromAdminPage<T>(page: { mainFrame(): { url(): string } }, source: unknown, frame: { url(): string }, url: string, call: () => T) {
  return source === page && frame === page.mainFrame() && frame.url() === url ? call() : { ok: false } as const;
}

function validCall(value: unknown): value is HostedCall {
  if (!Array.isArray(value)) return false;
  const [method, first, second, answer, scope, deadline] = value;
  switch (method) {
    case 'takeOffers': return value.length === 2 && Number.isInteger(first) && first >= 0 && first <= 8;
    case 'revoke': return value.length === 2 && isDigest(first);
    case 'publish': return value.length === 3 && isDigest(first) && isExpiry(second);
    case 'active': case 'answered': return value.length === 3 && isId(first) && isDigest(second);
    case 'finish': return value.length === 6 && isId(first) && isDigest(second) && (answer === null
      ? scope === null && deadline === null
      : typeof answer === 'string' && answer.length <= 16_384 && /^dsdweb1\.[A-Za-z0-9_-]+$/.test(answer)
        && isDigest(scope) && (deadline === null || isExpiry(deadline)));
    default: return false;
  }
}

/** Remote credentials stay in the Node adapter. The browser receives only protocol results or a fixed failure. */
export function hostedControl(mailbox: HostedMailbox, lifetime: AbortSignal) {
  let verified = false;
  let checking: Promise<boolean> | undefined;
  let nextCheck = 0;
  return async (value: unknown): Promise<HostedReply> => {
    if (!validCall(value) || lifetime.aborted) return { ok: false };
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(4500)]);
    try {
      if (!verified) {
        if (!checking && Date.now() >= nextCheck) {
          checking = mailbox.ready(signal).catch(() => false).finally(() => { checking = undefined; nextCheck = Date.now() + 5000; });
        }
        verified = await checking ?? false;
        if (!verified) return { ok: false };
      }
      signal.throwIfAborted();
      const args = value;
      switch (args[0]) {
        case 'takeOffers': return { ok: true, value: await mailbox.takeOffers(signal, args[1]) };
        case 'revoke': await mailbox.revoke(args[1], signal); return { ok: true, value: null };
        case 'publish': return { ok: true, value: await mailbox.publish(args[1], args[2], signal) };
        case 'active': return { ok: true, value: await mailbox.active(args[1], args[2], signal) };
        case 'answered': return { ok: true, value: await mailbox.answered(args[1], args[2], signal) };
        case 'finish': return { ok: true, value: await mailbox.finish(args[1], args[2], args[3], args[4], args[5] ?? undefined, signal) };
      }
    } catch {
      verified = false;
      return { ok: false };
    }
  };
}
