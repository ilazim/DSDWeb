// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from 'vitest';
import { ClientConnection } from './client';
import { filterFrame, filterHistoryItem } from './filter';
import { HostConnection, type HostOptions } from './host';
import { generateIdentity } from './identity';
import { builtinRoles, type Role } from './permissions';
import { envelope, type ReceivePreferences } from './protocol';
import { linkPair } from './testing';

const everything: ReceivePreferences = { selection: { kind: 'allAllowed' }, audioMode: 'mix' };
const only = (...ids: number[]): ReceivePreferences => ({ selection: { kind: 'only', ids }, audioMode: 'mix' });
const slot = (tg_id: number, kind = 2, enc: boolean | null = false) => ({ tg_id, kind, enc, slot: 0, state: 2 });
const row = (target_id: number, extra = {}) => ({ target_id, category: 2, gi: 0, enc: 0, ring: 'r', slot: 0, push: target_id, ...extra });
const call = { type: 'call', seq: 0, slots: [slot(100), slot(200)] };
const role = builtinRoles.operator;

async function setup(preferences: ReceivePreferences, authorized: Role = role, hooks: Partial<HostOptions> = {}) {
  const links = linkPair();
  const [hostIdentity, identity] = await Promise.all([generateIdentity(), generateIdentity()]);
  const host = new HostConnection({ link: links.host, identity: hostIdentity, authorize: () => authorized,
    execute: async () => ({ what: 'call', data: call }), history: async () => ({ items: [row(100), row(200)] }), ...hooks });
  const client = new ClientConnection({ link: links.client, identity, pinnedHostKey: hostIdentity.publicKey, receivePreferences: preferences });
  return { host, client, links };
}

test('the first snapshot and audible label use signed preferences; role edits recompute the stored request', async () => {
  const { host, client, links } = await setup(only(100, 200), { ...role, talkgroups: [100] });
  host.onReady(() => {
    host.publish('call', call);
    host.publishAudible(0, [{ slot: 0, tg_id: 200, kind: 'group', enc: false }]);
  });
  const session = await client.connect();
  expect(session.receive).toEqual({ revision: 0, effectiveSelection: only(100).selection, audioMode: 'mix' });
  expect(links.host.reliable.sent.map((raw) => JSON.parse(raw))).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'live', data: { type: 'call', seq: 0, slots: [slot(100)] } }),
    expect.objectContaining({ type: 'audible', calls: [] }),
  ]));
  host.updateRole({ ...role, talkgroups: [200] });
  await vi.waitFor(() => expect(client.receiveState?.effectiveSelection).toEqual(only(200).selection));
  expect(host.receivePreferences).toEqual(only(100, 200));
  client.close();
});

test('audible: audio.decrypted alone hears an encrypted call but is told nothing that identifies it; Encryption metadata adds the call', async () => {
  const hears: Role = { name: 'Hears', permissions: ['audio.listen', 'audio.decrypted'] };
  const calls = [
    { slot: 0, tg_id: 100, kind: 'group' as const, enc: true, decrypted: true, callId: 'enc-one', tg_text: 'Secret TG', protocol_label: 'DMR' },
    { slot: 1, tg_id: 200, kind: 'group' as const, enc: false, callId: 'clear-one', tg_text: 'Dispatch' },
    // A call with no key applied is never audible, so it is not counted either, even if it were offered.
    { slot: 1, tg_id: 300, kind: 'group' as const, enc: true, decrypted: false, callId: 'enc-two' },
  ];
  const audible = async (authorized: Role) => {
    const { host, client, links } = await setup(everything, authorized);
    host.onReady(() => { host.publishAudible(0, calls); });
    await client.connect();
    const frames = links.host.reliable.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type === 'audible');
    client.close();
    return frames;
  };
  const [anonymous] = await audible(hears);
  expect(anonymous.calls).toEqual([{ slot: 1, tg_id: 200, kind: 'group', callId: 'clear-one', tg_text: 'Dispatch' }]);
  expect(anonymous.encrypted).toBe(1);
  expect(JSON.stringify(anonymous)).not.toMatch(/enc-one|enc-two|Secret TG|"tg_id":100|"tg_id":300|"enc":true|"decrypted"/);
  const [named] = await audible({ ...hears, permissions: [...hears.permissions, 'live.encryption'] });
  expect(named.calls.map((entry: { callId: string }) => entry.callId)).toEqual(['enc-one', 'clear-one']);
  expect(named).not.toHaveProperty('encrypted');
  // Nothing encrypted audible: the frame has no count at all.
  const { host, client, links } = await setup(everything, hears);
  host.onReady(() => { host.publishAudible(0, [calls[1]]); });
  await client.connect();
  expect(links.host.reliable.sent.map((raw) => JSON.parse(raw)).find((message) => message.type === 'audible')).not.toHaveProperty('encrypted');
  client.close();
});

test('call policy refuses private, unknown, and protected identities and projects event updates', () => {
  const selection = only(100).selection;
  const frame = { ...call, slots: [slot(100), slot(100, 3), slot(100, 0), slot(100, 2, true), slot(100, 2, null), slot(200)] };
  // Operator holds Encryption metadata: it sees the encrypted call as metadata (red: no audio), never the unknown one.
  expect(filterFrame(role, 'call', frame, undefined, selection)?.slots).toEqual([slot(100), { ...slot(100, 2, true), decrypted: false }]);
  const plain = { ...role, permissions: role.permissions.filter((permission) => permission !== 'live.encryption') } satisfies Role;
  expect(filterFrame(plain, 'call', frame, undefined, selection)?.slots).toEqual([slot(100)]);
  // audio.decrypted lets a role hear a call, not learn who is on it: the encrypted slot is not listed, only counted.
  const scope = { ...plain, permissions: [...plain.permissions, 'audio.decrypted'] } satisfies Role;
  expect(filterFrame(scope, 'call', frame, undefined, selection)?.slots).toEqual([slot(100)]);
  expect(filterFrame(scope, 'call', frame, undefined, selection)).toMatchObject({ encrypted: 1, decrypted: 0 });
  const candidate = row(100, { event: 'another group appears in this compound description', tgt_str: 'another label' });
  const event = (value: unknown) => filterFrame(role, 'event', { type: 'event', update: true, row: value }, undefined, selection);
  expect(event(candidate)).toEqual({ type: 'event', update: true, row: { target_id: 100, category: 2, ring: 'r', slot: 0, push: 100 } });
  for (const denied of [row(200), row(100, { gi: 1 }), row(100, { enc: 1 }), row(100, { enc: undefined }), row(100, { category: 4 })]) {
    expect(event(denied)).toBeUndefined();
    expect(filterHistoryItem(role, 'events', denied, undefined, selection)).toBeUndefined();
  }
});

test('in-flight get and history use current preferences and reject live data in audio mode', async () => {
  let finishGet!: (value: unknown) => void;
  let finishHistory!: (value: { items: unknown[] }) => void;
  const execute = vi.fn(() => new Promise((resolve) => { finishGet = resolve; }));
  const history = vi.fn(() => new Promise<{ items: unknown[] }>((resolve) => { finishHistory = resolve; }));
  const { client } = await setup(only(100), role, { execute, history });
  await client.connect();
  const get = client.request('get', { what: 'call' });
  const page = client.history('events');
  await vi.waitFor(() => expect(history).toHaveBeenCalledOnce());
  await expect(client.setReceivePreferences(only(200))).resolves.toMatchObject({ revision: 1, effectiveSelection: only(200).selection });
  finishGet({ what: 'call', data: call });
  finishHistory({ items: [row(100), row(200)] });
  await expect(get).resolves.toMatchObject({ data: { slots: [slot(200)] } });
  await expect(page).resolves.toMatchObject({ items: [expect.objectContaining({ target_id: 200 })] });
  client.setMode('audio');
  const denied = client.request('get', { what: 'call' });
  const assertion = expect(denied).rejects.toMatchObject({ code: 'denied' });
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  finishGet({ what: 'call', data: call });
  await assertion;
  client.close();
});

test('an event update can remove a displayed row and supersedes a stale history result', async () => {
  const { host, client, links } = await setup(only(100));
  await client.connect();
  host.publish('event', { row: row(100) });
  host.publish('event', { update: true, row: row(100, { enc: 1 }) });
  expect(links.host.reliable.sent.map((raw) => JSON.parse(raw))).toContainEqual({ ...envelope('event_remove'), key: '["","r",0,100]' });
  await expect(client.history('events')).resolves.toMatchObject({ items: [] });
  client.close();
});

test('a call that becomes protected while get is pending cannot leave from a stale reply', async () => {
  let complete!: (result: unknown) => void;
  const execute = vi.fn(() => new Promise((resolve) => { complete = resolve; }));
  const { host, client } = await setup(only(100), role, { execute });
  await client.connect();
  host.publish('call', call);
  const pending = client.request('get', { what: 'call' });
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  host.publish('call', { ...call, slots: [slot(100, 2, true)] });
  complete({ what: 'call', data: call });
  // Operator sees the call's metadata but never its audio: it is red.
  await expect(pending).resolves.toMatchObject({ what: 'call', data: { slots: [{ enc: true, decrypted: false }] } });
  execute.mockResolvedValueOnce({ what: 'call', data: call });
  await expect(client.request('get', { what: 'call' })).resolves.toMatchObject({ what: 'call', data: { slots: [{ enc: true, decrypted: false }] } });
  client.close();
});

test('preference edits are rate-limited and cannot grant permissions', async () => {
  const { client, host } = await setup(only(100));
  await client.connect();
  const edits = [client.setReceivePreferences(only(200)), client.setReceivePreferences(only())];
  const results = await Promise.allSettled(edits);
  expect(results).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'busy' } }]);
  expect(host.receivePreferences).toEqual(only(200));
  client.close();
  const denied = await setup(only(100), { name: 'Restricted', permissions: [] });
  await denied.client.connect();
  await expect(denied.client.setReceivePreferences(only(200))).rejects.toMatchObject({ code: 'denied' });
  denied.client.close();
});
