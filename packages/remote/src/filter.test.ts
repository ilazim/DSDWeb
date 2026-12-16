// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest';
import { decideCommand, filterFrame, filterGetResult, filterHistoryItem, mayReceiveSpectrum } from './filter';
import { builtinRoles, canReceiveAudio, parseRole, permissions, type Role } from './permissions';

const { owner, operator, listener, monitor, feed } = builtinRoles;
const nothing: Role = { name: 'None', permissions: [] };

const slot = (tg: number, extra: Record<string, unknown> = {}) => ({
  slot: 0, state: 2, protocol_label: 'P25', tg_id: tg, src_id: 1234, tg_text: `TG ${tg}`, src_text: 'Unit', enc: false, ...extra,
});
const callFrame = { type: 'call', seq: 1, slots: [slot(100), slot(200)] };

describe('built-in roles', () => {
  test('match the documented permission sets', () => {
    expect(owner.permissions).toHaveLength(permissions.length - 2);
    expect(owner.permissions).not.toContain('audio.talkgroups');
    expect(listener.permissions).toEqual(['live.view', 'audio.listen']);
    expect(monitor.permissions).toEqual(['live.view', 'live.spectrum']);
    expect(feed.permissions).toEqual(['audio.listen', 'audio.talkgroups']);
    expect(operator.permissions).toEqual(expect.arrayContaining(['control.tune', 'control.trunking', 'history.events', 'history.recordings']));
    expect(operator.permissions).not.toContain('control.lists');
    expect(operator.permissions).not.toContain('control.session');
  });

  test('no built-in role has audio.decrypted', () => {
    for (const role of Object.values(builtinRoles)) expect(role.permissions).not.toContain('audio.decrypted');
  });

  test('a role with an unknown permission or extra field is invalid', () => {
    expect(() => parseRole({ name: 'x', permissions: ['live.view', 'root'] })).toThrow();
    expect(() => parseRole({ name: 'x', permissions: [], admin: true })).toThrow();
    expect(parseRole({ name: 'x', permissions: ['live.view'], talkgroups: [1] })).toMatchObject({ talkgroups: [1] });
  });
});

describe('live frames', () => {
  test('a role with no permissions receives nothing', () => {
    for (const topic of ['status', 'system', 'call', 'event', 'metrics', 'quality', 'positions']) {
      expect(filterFrame(nothing, topic, { type: topic, seq: 1, slots: [slot(1)] })).toBeUndefined();
    }
  });

  test('an unknown topic and non-objects are dropped', () => {
    expect(filterFrame(owner, 'result', { type: 'result' })).toBeUndefined();
    expect(filterFrame(owner, '__proto__', {})).toBeUndefined();
    expect(filterFrame(owner, 'call', 'text')).toBeUndefined();
    expect(filterFrame(owner, 'call', null)).toBeUndefined();
  });

  test('a Listener gets calls, status and system', () => {
    expect(filterFrame(listener, 'call', callFrame)?.slots).toHaveLength(2);
    expect(filterFrame(listener, 'status', { type: 'status', seq: 1, synctype: 1, message: null, available: false })).toBeDefined();
    expect(filterFrame(listener, 'system', { type: 'system', seq: 1, synctype: 1 })).toBeDefined();
  });

  test('fields the engine adds later do not pass until listed', () => {
    const out = filterFrame(listener, 'status', { type: 'status', seq: 1, synctype: 1, internal_path: '/home/user', debug: { a: 1 } });
    expect(out).toEqual({ type: 'status', seq: 1, synctype: 1 });
    const slots = filterFrame(listener, 'call', { type: 'call', seq: 1, slots: [slot(1, { radio_secret_field: 'x', host_path: 'C:\\' })] })?.slots as object[];
    expect(slots[0]).not.toHaveProperty('host_path');
    expect(slots[0]).not.toHaveProperty('radio_secret_field');
  });

  test('event rows lose the engine-internal field', () => {
    const row = { ring: 'main', slot: 0, push: 1, category: 1, source_id: 1, target_id: 5, src_str: 'a', tgt_str: 'b', event_time: 1,
      sysid_string: '', site_text: '', alias: '', text: 'hi', gps: '', event: 'e', internal: 'raw engine state' };
    const out = filterFrame(listener, 'event', { type: 'event', seq: 1, update: false, row });
    expect(out?.row).toMatchObject({ text: 'hi', target_id: 5 });
    expect(out?.row).not.toHaveProperty('internal');
  });

  test('key material is removed at any depth, for every role', () => {
    const dirty = { type: 'status', seq: 1, synctype: 1, message: { text: 'ok', expires: 1, key: '0011', nested: { aes_key: 'ff', rc4_key: 'aa', note: 'kept' } } };
    for (const role of [owner, operator, listener, { ...owner, permissions: [...permissions] }]) {
      const text = JSON.stringify(filterFrame(role, 'status', dirty));
      expect(text).not.toMatch(/0011|"ff"|"aa"|key/i);
      expect(text).toContain('kept');
    }
    const callWithKey = { type: 'call', seq: 1, slots: [slot(1, { keystream: 'zz', enc_key_id: 5, key: 'k' })] };
    expect(JSON.stringify(filterFrame(owner, 'call', callWithKey))).not.toMatch(/keystream|enc_key_id|"key"/);
  });

  test('input is not modified', () => {
    const frame = structuredClone(callFrame);
    filterFrame({ ...listener, talkgroups: [100] }, 'call', frame);
    expect(frame).toEqual(callFrame);
  });

  test('positions need live.view and are withheld from talkgroup-limited roles', () => {
    const position = { type: 'position', seq: 1, pos_stream: 's', pos_seq: 1, protocol: 1, flags: 0, lat: 1, lon: 2, source_id: 3, source_text: '', label: '', rx_time: 1 };
    expect(filterFrame(listener, 'positions', position)).toBeDefined();
    expect(filterFrame({ ...listener, talkgroups: [100] }, 'positions', position)).toBeUndefined();
    expect(filterFrame(feed, 'positions', position)).toBeUndefined();
  });
});

describe('talkgroup limits', () => {
  const limited: Role = { ...listener, permissions: [...listener.permissions, 'audio.talkgroups'], talkgroups: [100] };

  test('calls of other talkgroups are removed', () => {
    const out = filterFrame(limited, 'call', callFrame);
    expect((out?.slots as { tg_id: number }[]).map((s) => s.tg_id)).toEqual([100]);
  });

  test('a limit with no list allows nothing', () => {
    const none: Role = { name: 'x', permissions: ['live.view', 'audio.listen', 'audio.talkgroups'] };
    expect(filterFrame(none, 'call', callFrame)?.slots).toEqual([]);
    expect(canReceiveAudio(none, { tg_id: 100 })).toBe(false);
  });

  test('Feed gets call metadata for its talkgroups only, without radio identities', () => {
    const role: Role = { ...feed, talkgroups: [200] };
    const out = filterFrame(role, 'call', callFrame);
    expect(out?.slots).toEqual([{ slot: 0, state: 2, tg_id: 200, tg_text: 'TG 200' }]);
    expect(filterFrame(role, 'status', { type: 'status', seq: 1, synctype: 1 })).toBeUndefined();
    expect(filterFrame(role, 'event', { type: 'event', seq: 1, update: false, row: {} })).toBeUndefined();
  });

  test('event rows of other talkgroups are removed', () => {
    const row = (target: number) => ({ type: 'event', seq: 1, update: false, row: { target_id: target, text: 't' } });
    expect(filterFrame(limited, 'event', row(100))).toBeDefined();
    expect(filterFrame(limited, 'event', row(200))).toBeUndefined();
    expect(filterFrame(limited, 'event', { type: 'event', seq: 1, update: false, row: { text: 'no target' } })).toBeUndefined();
  });

  test('radio names are looked up only for an authorized source in a matching scope', () => {
    const name = vi.fn((scope: string, id: number) => scope === 'A' && id === 1234 ? 'Host name' : undefined);
    const scoped = { radio_scope: 'A', src_label: 'Decoded alias' };
    const frame = { ...callFrame, slots: [slot(100, scoped), slot(200, scoped), slot(100, { ...scoped, kind: 3 }),
      slot(100, { ...scoped, radio_scope: 'B' })] };
    const slots = filterFrame(limited, 'call', frame, name)?.slots;
    expect(slots).toEqual([expect.objectContaining({ src_label: 'Host name' }), expect.objectContaining({ src_label: 'Decoded alias' })]);
    expect(JSON.stringify(slots)).not.toContain('radio_scope');
    expect(name.mock.calls).toEqual([['A', 1234], ['B', 1234]]);
    name.mockClear();
    expect(JSON.stringify(filterFrame({ ...feed, talkgroups: [100] }, 'call', frame, name))).not.toMatch(/alias|src_|Host name/);

    const row = { source_id: 1234, target_id: 100, gi: 0, radio_scope: 'A', alias: 'Decoded alias' };
    const event = { type: 'event', seq: 1, row };
    expect(filterFrame(limited, 'event', { ...event, row: { ...row, gi: 1 } }, name)).toBeUndefined();
    expect(filterHistoryItem(limited, 'events', row, name)).toBeUndefined();
    const historyRole: Role = { ...limited, permissions: ['history.events'] };
    expect(filterHistoryItem(historyRole, 'events', { ...row, target_id: 200 }, name)).toBeUndefined();
    expect(name).not.toHaveBeenCalled();
    expect(filterFrame(limited, 'event', event, name)?.row).toEqual({ source_id: 1234, target_id: 100, alias: 'Decoded alias', src_label: 'Host name' });
    expect(filterHistoryItem(historyRole, 'events', row, name)).toEqual({ source_id: 1234, target_id: 100, alias: 'Decoded alias', src_label: 'Host name' });
  });
});

describe('audio and decrypted audio', () => {
  test('audio needs audio.listen', () => {
    expect(canReceiveAudio(listener, { tg_id: 1 })).toBe(true);
    expect(canReceiveAudio(monitor, { tg_id: 1 })).toBe(false);
  });

  test('encrypted calls need audio.decrypted, which no built-in role has', () => {
    for (const role of Object.values(builtinRoles)) expect(canReceiveAudio(role, { tg_id: 1, enc: true })).toBe(false);
    const granted: Role = { ...listener, permissions: [...listener.permissions, 'audio.decrypted'] };
    expect(canReceiveAudio(granted, { tg_id: 1, enc: true })).toBe(true);
    expect(canReceiveAudio({ ...granted, permissions: ['audio.decrypted'] }, { tg_id: 1, enc: true })).toBe(false);
  });

  test('spectrum needs live.spectrum', () => {
    expect(mayReceiveSpectrum(monitor)).toBe(true);
    expect(mayReceiveSpectrum(operator)).toBe(true);
    expect(mayReceiveSpectrum(listener)).toBe(false);
  });
});

describe('commands', () => {
  test('are allowed only with the matching permission', () => {
    expect(decideCommand(operator, 'rtl_set_freq', { value: 851_000_000 })).toMatchObject({ allowed: true });
    expect(decideCommand(operator, 'trunk_set', { value: 1 })).toMatchObject({ allowed: true });
    expect(decideCommand(operator, 'import_group_list', { csv: 'a' })).toMatchObject({ allowed: false, reason: 'denied', permission: 'control.lists' });
    expect(decideCommand(operator, 'quit', undefined)).toMatchObject({ allowed: false, reason: 'denied' });
    expect(decideCommand(owner, 'quit', undefined)).toMatchObject({ allowed: true });
  });

  test('a Listener, Monitor and Feed control nothing', () => {
    for (const role of [listener, monitor, feed, nothing]) {
      for (const command of ['rtl_set_freq', 'trunk_set', 'tg_hold_set', 'import_channel_map', 'quit', 'all_mutes_toggle']) {
        expect(decideCommand(role, command, { value: 1 })).toMatchObject({ allowed: false });
      }
    }
  });

  test('commands that are not listed are refused for everyone, even Owner', () => {
    for (const command of ['subscribe', 'unsubscribe', 'list_commands', 'hello', 'set_keys', 'load_keys', 'import_keyring', 'constructor', '__proto__', 'toString', '']) {
      expect(decideCommand(owner, command, undefined)).toMatchObject({ allowed: false, reason: 'unknown_command' });
    }
  });

  test('params are checked after the permission and must match exactly', () => {
    expect(decideCommand(operator, 'rtl_set_freq', { value: -1 })).toMatchObject({ allowed: false, reason: 'invalid_params' });
    expect(decideCommand(operator, 'rtl_set_freq', { value: 1.5 })).toMatchObject({ allowed: false, reason: 'invalid_params' });
    expect(decideCommand(operator, 'trunk_set', { value: 2 })).toMatchObject({ allowed: false, reason: 'invalid_params' });
    expect(decideCommand(operator, 'trunk_set', { value: 1, extra: 1 })).toMatchObject({ allowed: false, reason: 'invalid_params' });
    expect(decideCommand(operator, 'trunk_set', undefined)).toMatchObject({ allowed: false, reason: 'invalid_params' });
    // a denied command does not reveal whether its params were valid
    expect(decideCommand(listener, 'trunk_set', { value: 99 })).toMatchObject({ allowed: false, reason: 'denied' });
  });

  test('get returns only data the live filter allows', () => {
    expect(decideCommand(listener, 'get', { what: 'call' })).toMatchObject({ allowed: true });
    expect(decideCommand(feed, 'get', { what: 'call' })).toMatchObject({ allowed: false, reason: 'denied' });
    expect(decideCommand(owner, 'get', { what: 'scan_avoids' })).toMatchObject({ allowed: false, reason: 'invalid_params' });
    expect(decideCommand(owner, 'get', { what: 'snapshot' })).toMatchObject({ allowed: false, reason: 'invalid_params' });
    expect(filterGetResult(listener, { what: 'call', data: { ...callFrame, slots: [slot(1, { key: 'x' })] } })).toBeDefined();
    expect(JSON.stringify(filterGetResult(listener, { what: 'call', data: { ...callFrame, slots: [slot(1, { key: 'x' })] } }))).not.toContain('"key"');
    expect(filterGetResult(listener, { what: 'scan_avoids', data: {} })).toBeUndefined();
    expect(filterGetResult(monitor, { what: 'call', data: callFrame })).toBeDefined();
  });
});

describe('history', () => {
  const row = { target_id: 100, text: 'x', internal: 'y' };

  test('needs the matching permission', () => {
    expect(filterHistoryItem(operator, 'events', row)).toEqual({ target_id: 100, text: 'x' });
    expect(filterHistoryItem(listener, 'events', row)).toBeUndefined();
    expect(filterHistoryItem(listener, 'recordings', { id: '1', tg_id: 1 })).toBeUndefined();
  });

  test('encrypted recordings need audio.decrypted, and talkgroup limits apply', () => {
    const recording = { id: '1', tg_id: 100, enc: true, path: 'C:\\secret' };
    const role: Role = { name: 'x', permissions: ['history.recordings'], talkgroups: [100] };
    expect(filterHistoryItem(role, 'recordings', recording)).toBeUndefined();
    const granted = { ...role, permissions: [...role.permissions, 'audio.decrypted' as const] };
    expect(filterHistoryItem(granted, 'recordings', recording)).toEqual({ id: '1', tg_id: 100, enc: true });
    expect(filterHistoryItem(granted, 'recordings', { id: '2', tg_id: 7 })).toBeUndefined();
  });
});
