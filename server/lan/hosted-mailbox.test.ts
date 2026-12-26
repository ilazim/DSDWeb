// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { chmod, link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { HostedMailboxError, openHostedMailbox, type HostedMailboxConfig } from './hosted-mailbox';

const projectOrigin = 'https://receiver-mailbox.test';
const publishableKey = 'sb_publishable_synthetic_headless_test';
const receiverId = '2c1743bb-0db8-45cf-9b01-ec863b85b8dc';
const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const hostKey = Buffer.from(await webcrypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url');
const ownerCredential = 'synthetic-owner-' + 'x'.repeat(27);
const digest = 'ab'.repeat(32);
const scope = 'ab'.repeat(31) + 'cd';
const attempt = '9c898756-720f-43c6-a4ad-24136e7e6e1c';
const relayAttempt = 'be73fabe-fac6-4d33-bd6e-5811be586828';
const offer = 'dsdweb-pair1.YWJj';
const answer = 'dsdweb1.ZGVm';

const pathFor = (rpc: string) => `${projectOrigin}/rest/v1/rpc/${rpc}`;
const reply = (value: unknown) => Response.json(value);
const checkError = (code: HostedMailboxError['code']) => (error: unknown) => {
  assert(error instanceof HostedMailboxError);
  assert.equal(error.code, code);
  assert.equal(error.cause, undefined);
  assert(!String(error.stack).includes(ownerCredential));
  assert(!String(error.stack).includes(projectOrigin));
  return true;
};

async function fixture(t: TestContext): Promise<HostedMailboxConfig> {
  const directory = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-hosted-mailbox-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'owner.txt');
  await writeFile(path, `${ownerCredential}\r\n`, { flag: 'wx', mode: 0o600 });
  if (process.platform === 'win32') await privateAcl(path);
  return { projectOrigin, publishableKey, receiverId, ownerCredentialFile: path };
}

async function privateAcl(path: string, grantUsers = false) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:DSDWEB_TEST_CREDENTIAL
    $acl = Get-Acl -LiteralPath $path
    $acl.SetAccessRuleProtection($true, $false)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $users = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $acl.PurgeAccessRules($users)
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')
    $acl.SetAccessRule($rule)
    if ($env:DSDWEB_TEST_GRANT_USERS -eq 'yes') {
      $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($users, 'Read', 'Allow'))
    }
    Set-Acl -LiteralPath $path -AclObject $acl
  `;
  await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, DSDWEB_TEST_CREDENTIAL: path, DSDWEB_TEST_GRANT_USERS: grantUsers ? 'yes' : '' },
      windowsHide: true,
      timeout: 4000,
    });
}

type Args = Record<string, unknown>;
type Invoke = (rpc: string, args: Args, signal: AbortSignal) => Response | Promise<Response>;

function mock(invoke: Invoke): typeof fetch {
  return async (input, options) => {
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.credentials, 'omit');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('apikey'), publishableKey);
    assert.equal(headers.has('cookie'), false);
    assert(!headers.get('authorization')?.includes(ownerCredential));
    const url = new URL(String(input));
    const rpc = url.pathname.split('/').at(-1)!;
    assert.equal(url.href, pathFor(rpc));
    const args = JSON.parse(String(options.body)) as Args;
    assert.equal(args.owner_credential === ownerCredential, true);
    if (rpc === 'remote_host_receiver') assert.equal(args.public_key, hostKey);
    else assert.equal(args.receiver, receiverId);
    assert(options.signal instanceof AbortSignal);
    return invoke(rpc, args, options.signal);
  };
}

const readyRow = { id: receiverId, host_key: hostKey, name: 'Synthetic host' };
const directRow = { id: attempt, invite_digest: digest, offer, relay: false };
const neverFetch: typeof fetch = () => { throw new Error('Unexpected fetch in fixture'); };

test('strict config and private regular credential validation do not contact the mailbox', async (t) => {
  const config = await fixture(t);
  for (const changed of [
    { projectOrigin: 'http://receiver-mailbox.test' }, { projectOrigin: `${projectOrigin}/` },
    { projectOrigin: `${projectOrigin}/auth` }, { projectOrigin: `${projectOrigin}?query` },
    { projectOrigin: `${projectOrigin}#fragment` }, { projectOrigin: ` ${projectOrigin}` },
    { projectOrigin: 'https://user@receiver-mailbox.test' }, { receiverId: 'not-a-uuid' },
    { receiverId: `${receiverId}\n` }, { publishableKey: 'sb_secret_fixture' }, { publishableKey: 'legacy.jwt.fixture' },
    { publishableKey: `${publishableKey}\n` }, { ownerCredential: ownerCredential },
    { ownerCredentialFile: 'relative-file' }, { ownerCredentialFile: `${config.ownerCredentialFile}\n` },
  ]) await assert.rejects(openHostedMailbox({ ...config, ...changed }, hostKey, neverFetch), checkError('configuration'));
  await assert.rejects(openHostedMailbox(config, `${hostKey}\n`, neverFetch), checkError('configuration'));

  const directory = join(config.ownerCredentialFile, '..');
  for (const ownerCredentialFile of [directory, join(directory, 'missing')]) {
    await assert.rejects(openHostedMailbox({ ...config, ownerCredentialFile }, hostKey, neverFetch), checkError('credential'));
  }
  const linked = join(directory, 'hardlink');
  await link(config.ownerCredentialFile, linked);
  await assert.rejects(openHostedMailbox({ ...config, ownerCredentialFile: linked }, hostKey, neverFetch), checkError('credential'));
  await rm(linked);
  if (process.platform !== 'win32') {
    const symbolic = join(directory, 'symlink');
    await symlink(config.ownerCredentialFile, symbolic);
    await assert.rejects(openHostedMailbox({ ...config, ownerCredentialFile: symbolic }, hostKey, neverFetch), checkError('credential'));
    await chmod(config.ownerCredentialFile, 0o644);
  } else await privateAcl(config.ownerCredentialFile, true);
  await assert.rejects(openHostedMailbox(config, hostKey, neverFetch), checkError('credential'));
  if (process.platform !== 'win32') await chmod(config.ownerCredentialFile, 0o600);
  else await privateAcl(config.ownerCredentialFile);
  for (const invalid of [` ${ownerCredential}`, `${ownerCredential}\n\n`, `${ownerCredential}\x00`, 'x'.repeat(300)]) {
    await writeFile(config.ownerCredentialFile, invalid);
    await assert.rejects(openHostedMailbox(config, hostKey, neverFetch), checkError('credential'));
  }
  await writeFile(config.ownerCredentialFile, ownerCredential);
  assert.equal(typeof (await openHostedMailbox(config, hostKey, neverFetch)).ready, 'function');
});

test('only the matching binding is ready; auth and malformed response failures expose no upstream body', async (t) => {
  const config = await fixture(t);
  let mode = 'wrong';
  const mailbox = await openHostedMailbox(config, hostKey, mock((rpc) => {
    if (mode === 'denied') return Response.json({ message: ownerCredential }, { status: rpc === 'remote_host_receiver' ? 401 : 403 });
    if (mode === 'redirect') return Response.redirect('https://redirected-mailbox.test/', 307);
    if (mode === 'wrong') return reply({ ...readyRow, host_key: `${hostKey}x` });
    if (mode === 'oversize') return reply('x'.repeat(150_000));
    if (rpc === 'remote_host_receiver') return reply({ ...readyRow, owner_credential: ownerCredential });
    return reply({ owner_credential: ownerCredential });
  }));
  await assert.rejects(mailbox.publish(digest, null), checkError('not-ready'));
  assert.equal(await mailbox.ready(), false);
  mode = 'denied';
  await assert.rejects(mailbox.ready(), checkError('denied'));
  mode = 'oversize';
  await assert.rejects(mailbox.ready(), checkError('invalid-response'));
  mode = 'redirect';
  await assert.rejects(mailbox.ready(), checkError('unavailable'));
  mode = 'right';
  assert.equal(await mailbox.ready(), true);
  await assert.rejects(mailbox.publish(digest, null), checkError('invalid-response'));
  mode = 'denied';
  await assert.rejects(mailbox.publish(digest, null), checkError('denied'));
  await assert.rejects(mailbox.publish(digest, null), checkError('not-ready'));
  assert.equal('relay' in mailbox, false);
  assert.equal(Object.isFrozen(mailbox), true);
});

test('bounds and cancels readiness and mailbox requests without retrying RPCs', async (t) => {
  let calls = 0;
  const config = await fixture(t);
  const mailbox = await openHostedMailbox(config, hostKey, mock(async (rpc, _args, signal) => {
    calls++;
    if (rpc === 'remote_host_receiver' && calls === 1) return reply(readyRow);
    await sleep(20_000, undefined, { signal });
    throw new Error(ownerCredential);
  }));
  assert.equal(await mailbox.ready(), true);
  const controller = new AbortController();
  const waiting = assert.rejects(mailbox.publish(digest, null, controller.signal), checkError('aborted'));
  await sleep(25);
  controller.abort(new Error(ownerCredential));
  await waiting;
  assert.equal(calls, 2);
  await assert.rejects(mailbox.publish(digest, null, controller.signal), checkError('aborted'));
  assert.equal(calls, 2);
  const started = performance.now();
  await assert.rejects(mailbox.ready(), checkError('timeout'));
  assert(performance.now() - started < 6000);
  assert.equal(calls, 3);
});

test('preserves publish/revoke idempotency and forwards only the fixed scope', async (t) => {
  const config = await fixture(t);
  const published = new Map<string, unknown>();
  const revoked = new Set<string>();
  let network = true;
  const mailbox = await openHostedMailbox(config, hostKey, mock((rpc, args) => {
    if (rpc === 'remote_host_receiver') return reply(readyRow);
    if (rpc === 'remote_receiver_revoke') {
      assert.equal(args.invite_digest, digest);
      revoked.add(digest);
      published.delete(digest);
      return new Response(null, { status: 204 });
    }
    assert.equal(rpc, 'remote_receiver_publish');
    assert.equal(args.host_key, hostKey);
    assert.equal(args.invite_digest, digest);
    if (revoked.has(digest)) return reply(false);
    if (published.has(digest)) return reply(published.get(digest) === args.valid_until);
    published.set(digest, args.valid_until);
    if (!network) throw new Error(ownerCredential);
    return reply(true);
  }));
  assert.equal(await mailbox.ready(), true);
  const expires = Date.now() + 60_000;
  network = false;
  await assert.rejects(mailbox.publish(digest, expires), checkError('unavailable'));
  network = true;
  assert.equal(await mailbox.publish(digest, expires), true);
  assert.equal(await mailbox.publish(digest, expires), true);
  assert.equal(await mailbox.publish(digest, expires + 1), false);
  assert.equal(published.get(digest), new Date(expires).toISOString());
  await mailbox.revoke(digest);
  await mailbox.revoke(digest);
  assert.equal(await mailbox.publish(digest, expires), false);
  assert.equal(published.size, 0);
});

test('rejects invalid arguments and denied relay attempts; exposes only direct offer fields', async (t) => {
  const config = await fixture(t);
  const requests: string[] = [];
  const mailbox = await openHostedMailbox(config, hostKey, mock((rpc, args) => {
    requests.push(rpc);
    if (rpc === 'remote_host_receiver') return reply(readyRow);
    if (rpc === 'remote_receiver_take_offers') {
      assert.equal(args.batch_limit, 2);
      return reply([
        { ...directRow, owner_credential: ownerCredential, unexpected: { hidden: ownerCredential } },
        { ...directRow, id: relayAttempt, relay: true },
      ]);
    }
    if (rpc === 'remote_receiver_finish') {
      if (args.attempt === relayAttempt) {
        assert.equal(args.description, null);
        assert.equal(args.member_scope, null);
        assert.equal(args.member_deadline, null);
      } else {
        assert.equal(args.attempt, attempt);
        assert.equal(args.description, answer);
        assert.equal(args.member_scope, scope);
      }
      return reply(true);
    }
    assert.equal(rpc, 'remote_receiver_claim_active');
    assert.equal(args.attempt, attempt);
    return reply(true);
  }));
  assert.equal(await mailbox.ready(), true);
  for (const invalid of [() => mailbox.publish(`${digest}\n`, null), () => mailbox.publish(digest, Date.now() - 1),
    () => mailbox.publish(digest, Date.now() + 32 * 86_400_000), () => mailbox.publish(digest, NaN),
    () => mailbox.revoke('invalid'), () => mailbox.takeOffers(undefined, 9), () => mailbox.takeOffers(undefined, -1),
    () => mailbox.active('malformed', digest), () => mailbox.finish(attempt, digest, `${answer}\n`, scope, undefined),
    () => mailbox.finish(attempt, digest, answer, '', undefined), () => mailbox.finish(attempt, digest, null, scope, undefined),
    () => mailbox.finish(attempt, digest, answer.repeat(3000), scope, undefined)]) {
    await assert.rejects(invalid, checkError('invalid-argument'));
  }
  assert.deepEqual(await mailbox.takeOffers(undefined, 0), []);
  assert.equal(requests.length, 1);
  const offers = await mailbox.takeOffers(undefined, 2);
  assert.deepEqual(offers, [directRow]);
  assert(!JSON.stringify(offers).includes(ownerCredential));
  assert.equal(await mailbox.active(relayAttempt, digest), false);
  assert.equal(await mailbox.answered(relayAttempt, digest), false);
  assert.equal(await mailbox.finish(relayAttempt, digest, answer, scope, undefined), false);
  assert.equal(await mailbox.active(attempt, scope), false);
  assert.equal(await mailbox.active(attempt, digest), true);
  assert.equal(await mailbox.finish(attempt, digest, answer, scope, undefined), true);
  assert.equal(await mailbox.answered(attempt, digest), true);
  assert.equal(await mailbox.answered(attempt, digest), false);
  assert.deepEqual(requests, [
    'remote_host_receiver', 'remote_receiver_take_offers', 'remote_receiver_finish',
    'remote_receiver_claim_active', 'remote_receiver_finish', 'remote_receiver_claim_active',
  ]);
});

test('malformed offers and a revoke racing a claimed batch cannot expose a usable attempt', async (t) => {
  const config = await fixture(t);
  let batch: () => Promise<Response> = async () => reply([]);
  const mailbox = await openHostedMailbox(config, hostKey, mock((rpc) => {
    if (rpc === 'remote_host_receiver') return reply(readyRow);
    if (rpc === 'remote_receiver_revoke') return reply(null);
    assert.equal(rpc, 'remote_receiver_take_offers');
    return batch();
  }));
  assert.equal(await mailbox.ready(), true);
  for (const rows of [[directRow, directRow], [{ ...directRow, offer: `dsdweb-pair1.${ownerCredential}` }],
    [{ ...directRow, offer: `dsdweb-pair1.${'x'.repeat(16_384)}` }], [{ ...directRow, relay: 'false' }], { row: directRow }]) {
    batch = async () => reply(rows);
    await assert.rejects(mailbox.takeOffers(), checkError('invalid-response'));
  }
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  batch = () => promise;
  const late = mailbox.takeOffers();
  assert.deepEqual(await mailbox.takeOffers(), []);
  await mailbox.revoke(digest);
  resolve(reply([directRow]));
  assert.deepEqual(await late, []);
  assert.equal(await mailbox.finish(attempt, digest, answer, scope, undefined), false);
});
