// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { HostedMailboxError } from './hosted-mailbox';
import { provisionHostedReceiver, ProvisionHostedError } from './provision-hosted';

const newPublicKey = () => createECDH('prime256v1').generateKeys().toString('base64url');
const hostKey = newPublicKey();
const otherKey = newPublicKey();
const receiverId = '40962afc-d390-4924-bf60-7c7bf55d26ea';
const otherId = '0d34db9c-10f2-43e9-ba81-87d5db423f65';
const origin = 'https://provision-hosted.test';
const credential = 'fixture_provision_owner_' + 'x'.repeat(19);
const receiverName = 'Synthetic receiver';
const published = { receiverId, hostKey };
const ownerRow = { id: receiverId, host_key: hostKey, name: receiverName, unused: credential };
const checkError = (code: string) => (error: unknown) => {
  assert(error instanceof ProvisionHostedError || error instanceof HostedMailboxError);
  assert.equal(error.code, code);
  assert.equal(error.cause, undefined);
  assert(!String(error.stack).includes(credential));
  assert(!String(error.stack).includes(origin));
  return true;
};

async function protectDirectory(root: string) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:DSDWEB_TEST_DIRECTORY
    $acl = Get-Acl -LiteralPath $path
    $acl.SetAccessRuleProtection($true, $false)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $path -AclObject $acl
  `;
  await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, DSDWEB_TEST_DIRECTORY: root }, windowsHide: true, timeout: 4000,
    });
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(process.env.DSDWEB_TEST_TMP ?? tmpdir(), 'dsdweb-provision-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (process.platform === 'win32') await protectDirectory(root);
  const [webRoot, state, hostPath, setupPath, credentialPath] = ['web', 'state', 'host.json', 'provision.json', 'owner.txt'].map((name) => join(root, name));
  const chromiumPath = join(state!, 'chromium-profile');
  const bindingPath = join(state!, 'host-profile.json');
  const lock = join(state!, 'host.lock');
  await mkdir(webRoot!, { mode: 0o700 });
  await mkdir(state!, { mode: 0o700 });
  await mkdir(chromiumPath, { mode: 0o700 });
  const host = { state: 'state', admin: 'https://127.0.0.1:18877', endpoint: 'https://127.0.0.1:18876' };
  const setup = { projectOrigin: origin, publishableKey: 'sb_publishable_provision_fixture', ownerCredentialFile: 'owner.txt', receiverName };
  const binding = { version: 1, admin: host.admin, endpoint: host.endpoint, key: hostKey };
  const write = (path: string, value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  await Promise.all([write(hostPath!, host), write(setupPath!, setup), write(bindingPath, binding),
    writeFile(credentialPath!, `${credential}\r\n`, { mode: 0o600 })]);
  return {
    host, setup, binding, state: state!, credentialPath: credentialPath!, chromiumPath, lock, webRoot: webRoot!, hostPath: hostPath!, setupPath: setupPath!,
    changeHost: (changes: Record<string, unknown>) => write(hostPath!, { ...host, ...changes }),
    changeSetup: (changes: Record<string, unknown>) => write(setupPath!, { ...setup, ...changes }),
    changeBinding: (changes: Record<string, unknown>) => write(bindingPath, { ...binding, ...changes }),
    provision: (transport: typeof fetch, signal?: AbortSignal) => provisionHostedReceiver(hostPath!, setupPath!, { webRoot: webRoot!, transport, signal }),
  };
}

function mock(invoke: (rpc: string, signal: AbortSignal) => Response | Promise<Response>): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const rpc = url.pathname.split('/').at(-1)!;
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, `/rest/v1/rpc/${rpc}`);
    assert.equal(init?.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('apikey'), 'sb_publishable_provision_fixture');
    assert(!headers.has('cookie') && !headers.get('authorization')?.includes(credential));
    assert(init.signal instanceof AbortSignal);
    const body = JSON.parse(String(init.body));
    assert.equal(body.owner_credential === credential, true);
    assert.equal(body.public_key, hostKey);
    if (rpc === 'remote_host_register') assert.equal(body.receiver_name, receiverName);
    else assert.equal(rpc, 'remote_host_receiver');
    return invoke(rpc, init.signal);
  };
}

test('validates the private profile, settings and stopped state before sending a request', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; throw new Error('Unexpected request.'); };
  for (const changes of [{ version: 2 }, { admin: 'https://127.0.0.1:18879' }, { endpoint: `${f.host.endpoint}/` },
    { key: 'BA' + 'a'.repeat(84) + 'A' }]) {
    await f.changeBinding(changes);
    await assert.rejects(f.provision(transport), checkError('profile'));
  }
  await f.changeBinding({});
  await rm(f.chromiumPath, { recursive: true });
  await assert.rejects(f.provision(transport), checkError('profile'));
  await mkdir(f.chromiumPath, { mode: 0o700 });
  await writeFile(f.lock, '', { mode: 0o600 });
  await assert.rejects(f.provision(transport), checkError('locked'));
  assert.equal(await readFile(f.lock, 'utf8'), '');
  await rm(f.lock);
  for (const changes of [{ projectOrigin: `${origin}/` }, { projectOrigin: f.host.endpoint }, { receiverName: ' name' },
    { receiverName: 'a'.repeat(65) }, { publishableKey: 'sb_secret_fixture' }, { ownerCredential: credential }]) {
    await f.changeSetup(changes);
    await assert.rejects(f.provision(transport), checkError('configuration'));
  }
  await f.changeSetup({ ownerCredentialFile: 'web/owner.txt' });
  await writeFile(join(f.webRoot, 'owner.txt'), credential, { mode: 0o600 });
  await assert.rejects(f.provision(transport), checkError('configuration'));
  await f.changeSetup({ ownerCredentialFile: 'missing.txt' });
  await assert.rejects(f.provision(transport), checkError('credential'));
  await f.changeSetup({});
  if (process.platform !== 'win32') {
    await chmod(f.credentialPath, 0o644);
    await assert.rejects(f.provision(transport), checkError('credential'));
    await chmod(f.credentialPath, 0o600);
    const link = join(f.webRoot, '..', 'linked-owner.txt');
    await symlink(f.credentialPath, link);
    await f.changeSetup({ ownerCredentialFile: 'linked-owner.txt' });
    await assert.rejects(f.provision(transport), checkError('credential'));
  }
  assert.equal(calls, 0);
});

test('looks up, explicitly registers once, and returns only the public ID and profile key', async (t) => {
  const f = await fixture(t);
  let row: typeof ownerRow | null = null;
  const calls: string[] = [];
  const transport = mock((rpc) => {
    calls.push(rpc);
    if (rpc === 'remote_host_register') row = ownerRow;
    return Response.json(row);
  });
  const before = await Promise.all([readFile(f.hostPath), readFile(f.setupPath), readFile(f.credentialPath), readdir(f.state)]);
  assert.deepEqual(await f.provision(transport), published);
  assert.deepEqual(await f.provision(transport), published);
  assert.deepEqual(calls, ['remote_host_receiver', 'remote_host_register', 'remote_host_receiver']);
  assert.deepEqual(await Promise.all([readFile(f.hostPath), readFile(f.setupPath), readFile(f.credentialPath), readdir(f.state)]), before);
});

test('recovers a committed registration after a response loss with one read and no second write', async (t) => {
  const f = await fixture(t);
  for (const mode of ['network', 'invalid-json', 'null', 'uncommitted']) {
    let row: typeof ownerRow | null = null;
    const calls: string[] = [];
    const transport = mock((rpc) => {
      calls.push(rpc);
      if (rpc === 'remote_host_receiver') return Response.json(row);
      if (mode !== 'uncommitted') row = ownerRow;
      if (mode === 'null') return Response.json(null);
      if (mode === 'invalid-json') return new Response(`broken ${credential}`);
      throw new Error(credential);
    });
    if (mode === 'uncommitted') await assert.rejects(f.provision(transport), checkError('unconfirmed'));
    else assert.deepEqual(await f.provision(transport), published);
    assert.deepEqual(calls, ['remote_host_receiver', 'remote_host_register', 'remote_host_receiver']);
  }
});

test('refuses mismatched registrations and never overwrites an existing configured binding', async (t) => {
  const f = await fixture(t);
  let lookup: typeof ownerRow | null = null;
  let registered = ownerRow;
  let writes = 0;
  const transport = mock((rpc) => {
    if (rpc === 'remote_host_receiver') return Response.json(lookup);
    writes++;
    return Response.json(registered);
  });
  for (const change of [{ id: 'invalid' }, { host_key: otherKey }, { name: 'Other receiver' }]) {
    lookup = { ...ownerRow, ...change };
    await assert.rejects(f.provision(transport), checkError('conflict'));
  }
  assert.equal(writes, 0);
  lookup = null;
  registered = { ...ownerRow, id: 'invalid' };
  await assert.rejects(f.provision(transport), checkError('conflict'));
  assert.equal(writes, 1);
  const { receiverName: _name, ...owner } = f.setup;
  await f.changeHost({ hosted: { ...owner, receiverId, hostKey } });
  await assert.rejects(f.provision(transport), checkError('conflict'));
  lookup = { ...ownerRow, id: otherId };
  await assert.rejects(f.provision(transport), checkError('conflict'));
  lookup = ownerRow;
  assert.deepEqual(await f.provision(transport), published);
  await f.changeHost({ hosted: { ...owner, receiverId, hostKey: otherKey } });
  await assert.rejects(f.provision(transport), checkError('conflict'));
  assert.equal(writes, 1);
});

test('unavailable, refused, aborted or malformed initial lookup cannot fall through to registration', async (t) => {
  const f = await fixture(t);
  let response = () => Response.json({ message: credential }, { status: 401 });
  let calls = 0;
  const transport = mock((rpc) => {
    calls++;
    assert.equal(rpc, 'remote_host_receiver');
    return response();
  });
  await assert.rejects(f.provision(transport), checkError('denied'));
  response = () => new Response(null, { status: 204 });
  await assert.rejects(f.provision(transport), checkError('invalid-response'));
  response = () => new Response('', { status: 200 });
  await assert.rejects(f.provision(transport), checkError('invalid-response'));
  response = () => Response.json({ message: credential }, { status: 404 });
  await assert.rejects(f.provision(transport), checkError('unavailable'));
  response = () => Response.json({ message: credential }, { status: 503 });
  await assert.rejects(f.provision(transport), checkError('unavailable'));
  const cancel = new AbortController();
  cancel.abort(new Error(credential));
  await assert.rejects(f.provision(transport, cancel.signal), checkError('aborted'));
  assert.equal(calls, 5);
  const started = performance.now();
  await assert.rejects(f.provision(mock(async (rpc, signal) => {
    assert.equal(rpc, 'remote_host_receiver');
    await sleep(20_000, undefined, { signal });
    return Response.json(null);
  })), checkError('timeout'));
  assert(performance.now() - started < 8000);
});
