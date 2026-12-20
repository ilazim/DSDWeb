// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest';
import { decideCommand, filterFrame, filterGetResult, filterHistoryItem, mayReceiveSpectrum } from './filter';
import { builtinRoles, canReceiveAudio, parseRole, permissions, type Role } from './permissions';
import type { BandwidthMode, ReceiveSelection } from './protocol';

const { owner, operator, listener, monitor, feed } = builtinRoles;
const nothing: Role = { name: 'None', permissions: [] };

const slot = (tg: number, extra: Record<string, unknown> = {}) => ({
  slot: 0, state: 2, protocol_label: 'P25', tg_id: tg, src_id: 1234, tg_text: `TG ${tg}`, src_text: 'Unit', enc: false, kind: 2, ...extra,
});
const callFrame = { type: 'call', seq: 1, slots: [slot(100), slot(200)] };

describe('built-in roles', () => {
  test('match the documented permission sets', () => {
    expect(owner.permissions).toEqual(permissions.filter((permission) => permission !== 'audio.talkgroups' && permission !== 'audio.decrypted'));
    expect(owner.permissions).toContain('live.encryption');
    expect(listener.permissions).toEqual(['live.view', 'audio.listen']);
    expect(monitor.permissions).toEqual(['live.view', 'live.spectrum']);
    expect(feed.permissions).toEqual(['audio.listen', 'audio.talkgroups']);
    expect(operator.permissions).toEqual(['live.view', 'live.spectrum', 'live.encryption', 'audio.listen', 'history.events', 'history.recordings', 'control.tune', 'control.trunking']);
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
    const slots = filterFrame(listener, 'call', { type: 'call', seq: 1, slots: [slot(1, { radio_secret_field: 'x', host_path: 'C:\\',
      frequency_hz: 851_000_000, tg_label: 'Local label' })] })?.slots as object[];
    expect(slots[0]).not.toHaveProperty('host_path');
    expect(slots[0]).not.toHaveProperty('radio_secret_field');
    expect(slots[0]).not.toHaveProperty('frequency_hz');
    expect(slots[0]).not.toHaveProperty('tg_label');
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
    for (const role of [owner, operator, listener, { ...owner, permissions: permissions.filter((item) => item !== 'audio.talkgroups') }]) {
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
    expect(out?.slots).toEqual([{ slot: 0, state: 2, tg_id: 200, tg_text: 'TG 200', kind: 2 }]);
    expect(filterFrame(role, 'status', { type: 'status', seq: 1, synctype: 1 })).toBeUndefined();
    expect(filterFrame(role, 'event', { type: 'event', seq: 1, update: false, row: {} })).toBeUndefined();
  });

  test('event rows of other talkgroups are removed', () => {
    const row = (target: number) => ({ type: 'event', seq: 1, update: false, row: { target_id: target, category: 2, gi: 0, enc: 0, text: 't' } });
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

    const row = { source_id: 1234, target_id: 100, category: 2, enc: 0, gi: 0, radio_scope: 'A', alias: 'Decoded alias' };
    const event = { type: 'event', seq: 1, row };
    expect(filterFrame(limited, 'event', { ...event, row: { ...row, gi: 1 } }, name)).toBeUndefined();
    expect(filterHistoryItem(limited, 'events', row, name)).toBeUndefined();
    const historyRole: Role = { ...limited, permissions: ['history.events'] };
    expect(filterHistoryItem(historyRole, 'events', { ...row, target_id: 200 }, name)).toBeUndefined();
    expect(name).not.toHaveBeenCalled();
    expect(filterFrame(limited, 'event', event, name)?.row).toEqual({ source_id: 1234, target_id: 100, category: 2, src_label: 'Host name' });
    expect(filterHistoryItem(historyRole, 'events', row, name)).toEqual({ source_id: 1234, target_id: 100, category: 2, src_label: 'Host name' });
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

describe('encrypted calls', () => {
  const enc = (tg: number, extra: Record<string, unknown> = {}) => slot(tg, { enc: true, decryptable: true, algid: 37, kid: 1234, ...extra });
  const frame = (...slots: object[]) => ({ type: 'call', seq: 1, slots });
  const withPerms = (base: Role, ...extra: Role['permissions']): Role => ({ ...base, permissions: [...base.permissions, ...extra] });
  const plainRoles: [string, Role][] = [['Listener', listener], ['Monitor', monitor], ['Feed', { ...feed, talkgroups: [100] }]];
  const detailed = withPerms(listener, 'live.encryption');
  const audioDetailed = withPerms(listener, 'live.encryption', 'audio.decrypted');

  test('every role that receives call frames is told, with counts and no identity', () => {
    for (const [name, role] of plainRoles) {
      const out = filterFrame(role, 'call', frame(enc(100)));
      expect(out, name).toMatchObject({ encrypted: 1, decrypted: 0 });
      expect((out?.slots as object[]).filter((entry) => 'enc' in entry), name).toEqual([]);
      expect(JSON.stringify(out), name).not.toMatch(/1234|37|enc_|"enc"/);
    }
    expect(filterFrame(nothing, 'call', frame(enc(100)))).toBeUndefined();
  });

  test('without Encryption metadata a role sees no encrypted slot, even with audio.decrypted: it only hears, and is counted', () => {
    expect(filterFrame(listener, 'call', frame(enc(100)))?.slots).toEqual([]);
    const out = filterFrame(withPerms(listener, 'audio.decrypted'), 'call', frame(enc(100, { kid: 4321, algid: 38, src_id: 77, src_text: 'Unit', src_label: 'Alice', callId: 'abc' })));
    expect(out?.slots).toEqual([]);
    expect(out).toMatchObject({ encrypted: 1, decrypted: 1 });
    expect(JSON.stringify(out)).not.toMatch(/4321|\b38\b|\b77\b|Unit|Alice|abc|"tg_id"|"slot"|"callId"|enc_/);
    expect(Object.keys(out!).sort()).toEqual(['decrypted', 'encrypted', 'seq', 'slots', 'type']);
  });

  describe('audio.decrypted without live.encryption', () => {
    // A role that sees the live view and hears decrypted audio, but holds no Encryption metadata.
    const hearer = withPerms(listener, 'audio.decrypted');
    const clear = (tg: number, extra: Record<string, unknown> = {}) => slot(tg, { src_id: 900 + tg, src_text: 'ClearUnit', callId: `clear-${tg}`, slot: tg === 200 ? 1 : 0, ...extra });
    const mixed = frame(enc(100, { src_id: 77, src_text: 'SecretUnit', src_label: 'Alice', callId: 'enc-call', protocol_label: 'DMR' }),
      clear(200), enc(300, { slot: 1, decryptable: false, callId: 'enc-two', src_text: 'OtherUnit' }));
    const identifiers = /enc-call|enc-two|SecretUnit|OtherUnit|Alice|"tg_id":100|"tg_id":300|"src_id":77|"src_id":1234|enc_alg|enc_kid|\b1234\b|\b37\b/;

    test('normal mode: concurrent clear calls stay exactly as before and encrypted ones carry no identifier', () => {
      const out = filterFrame(hearer, 'call', mixed)!;
      expect(out.slots).toEqual([expect.objectContaining({ tg_id: 200, enc: false, src_id: 900 + 200, callId: 'clear-200' })]);
      expect(out).toMatchObject({ encrypted: 2, decrypted: 1 });
      expect(JSON.stringify(out)).not.toMatch(identifiers);
      // The same frame for a holder of Encryption metadata does carry them, so the difference is the permission and nothing else.
      expect(JSON.stringify(filterFrame(withPerms(hearer, 'live.encryption'), 'call', mixed))).toMatch(/enc-call/);
    });

    test('audio-only mode (no live.view): encrypted slots are not listed either, and clear audio labels are unchanged', () => {
      const audioOnly: Role = { name: 'Audio', permissions: ['audio.listen', 'audio.decrypted'] };
      const out = filterFrame(audioOnly, 'call', mixed)!;
      expect(out.slots).toEqual([{ callId: 'clear-200', slot: 1, state: 2, kind: 2, tg_id: 200, tg_text: 'TG 200' }]);
      expect(out).toMatchObject({ encrypted: 2, decrypted: 1 });
      expect(JSON.stringify(out)).not.toMatch(identifiers);
    });

    test('get(call) is filtered the same way', () => {
      const result = filterGetResult(hearer, { what: 'call', data: mixed }) as { data: Record<string, unknown> };
      expect((result.data.slots as object[]).length).toBe(1);
      expect(JSON.stringify(result)).not.toMatch(identifiers);
    });

    test('a bandwidth mode that carries no audio is never green, and the count stays anonymous', () => {
      const out = filterFrame(hearer, 'call', frame(enc(100)), undefined, undefined, 'text')!;
      expect(out).toMatchObject({ encrypted: 1, decrypted: 0, slots: [] });
    });

    test('scoping still applies to the anonymous count: out-of-scope encrypted calls change nothing', () => {
      const limited: Role = { ...hearer, permissions: [...hearer.permissions, 'audio.talkgroups'], talkgroups: [100] };
      expect(filterFrame(limited, 'call', frame(enc(200)))).not.toHaveProperty('encrypted');
      expect(filterFrame(limited, 'call', frame(enc(100)))).toMatchObject({ encrypted: 1, decrypted: 1, slots: [] });
      expect(filterFrame(hearer, 'call', frame(enc(100)), undefined, { kind: 'only', ids: [200] })).not.toHaveProperty('encrypted');
    });

    test('live event rows and the followed voice channel do not name an encrypted call either', () => {
      const encryptedRow = { ring: 'r', slot: 0, push: 1, category: 2, gi: 0, enc: 1, source_id: 77, target_id: 100, event: 'Group call', alias: 'Alice' };
      const live = (role: Role, row: unknown) => filterFrame(role, 'event', { type: 'event', row });
      const viewer = withPerms(hearer, 'history.events');
      expect(live(viewer, encryptedRow)).toBeUndefined();
      expect(live(viewer, { ...encryptedRow, enc: 0 })).toBeDefined();
      expect(live(withPerms(viewer, 'live.encryption'), encryptedRow)).toMatchObject({ row: { source_id: 77, target_id: 100 } });
      const status = { type: 'status', seq: 1, vc_freq_hz: 851375000, trunk_tuned: true, protocol: 'DMR' };
      expect(filterFrame(hearer, 'status', status)).not.toHaveProperty('vc_freq_hz');
      expect(filterFrame(withPerms(hearer, 'live.encryption'), 'status', status)).toHaveProperty('vc_freq_hz');
    });

    // Evidence, not a guarantee: history was out of scope for this change and still follows audio.decrypted. A role with
    // audio.decrypted and history.events / history.recordings can read identifiers of encrypted calls from history today.
    test('KNOWN, UNCHANGED: history events and recordings still reveal encrypted calls to audio.decrypted without live.encryption', () => {
      const historian = withPerms(hearer, 'history.events', 'history.recordings');
      const row = { ring: 'r', slot: 0, push: 1, category: 2, gi: 0, enc: 1, source_id: 77, target_id: 100, event: 'Group call' };
      expect(filterHistoryItem(historian, 'events', row)).toMatchObject({ source_id: 77, target_id: 100 });
      expect(filterHistoryItem(historian, 'recordings', { id: '1', tg_id: 100, src_id: 77, enc: true })).toMatchObject({ tg_id: 100, src_id: 77 });
      // The live stream for the same row is closed to that role.
      expect(filterFrame(historian, 'event', { type: 'event', row })).toBeUndefined();
    });

    test('key-like fields are still removed for every role, Owner included', () => {
      const dirty = enc(100, { aes_key: 'ff00', keyid: 'x', key: 'k', keystream: 'z', secret: 's', token: 't', rc4_key: 'r', mi: '12345678' });
      for (const role of [hearer, withPerms(hearer, 'live.encryption'), owner, operator]) {
        expect(JSON.stringify(filterFrame(role, 'call', frame(dirty)))).not.toMatch(/ff00|"keyid"|"key"|keystream|"secret"|"token"|rc4|12345678|aes_key/);
      }
    });
  });

  test('a holder of Encryption metadata sees the call and its algorithm and key id, but audio stays with audio.decrypted', () => {
    const out = filterFrame(detailed, 'call', frame(enc(100, { src_id: 77, src_label: 'Unit' })));
    expect(out?.slots).toEqual([expect.objectContaining({ enc: true, tg_id: 100, src_id: 77, enc_alg: 37, enc_kid: 1234, decrypted: false })]);
    expect(canReceiveAudio(detailed, { tg_id: 100, enc: true })).toBe(false);
  });

  test('Encryption metadata without live.view never reveals radio ids or names, nor algorithm and key id', () => {
    const audioOnly: Role = { name: 'Audio', permissions: ['audio.listen', 'live.encryption', 'audio.decrypted'] };
    const out = filterFrame(audioOnly, 'call', frame(enc(100, { src_id: 77, src_text: 'Unit', src_label: 'Alice' })));
    expect(out?.slots).toEqual([{ slot: 0, state: 2, kind: 2, tg_id: 100, tg_text: 'TG 100', enc: true, decrypted: true }]);
    expect(JSON.stringify(out)).not.toMatch(/77|Unit|Alice|1234|enc_alg|enc_kid/);
  });

  test('the green state needs audio.listen, audio.decrypted, a key, a scope that allows it, and a mode that carries audio', () => {
    const decrypted = (role: Role, extra: Record<string, unknown> = {}, selection?: ReceiveSelection, mode?: BandwidthMode) =>
      (filterFrame(role, 'call', frame(enc(100, extra)), undefined, selection, mode)?.slots as { decrypted?: boolean }[])[0]?.decrypted;
    expect(decrypted(audioDetailed)).toBe(true);
    expect(decrypted(audioDetailed, { decryptable: false })).toBe(false);
    expect(decrypted(audioDetailed, { decryptable: 'yes' })).toBe(false);
    expect(decrypted(audioDetailed, {}, undefined, 'text')).toBe(false);
    expect(decrypted(audioDetailed, {}, undefined, 'low')).toBe(true);
    expect(decrypted(detailed)).toBe(false);
    // Without audio.listen no audio is delivered, so the marker is red whatever else the role holds.
    const silent: Role = { ...audioDetailed, permissions: audioDetailed.permissions.filter((permission) => permission !== 'audio.listen') };
    expect(decrypted(silent)).toBe(false);
    // A muted talkgroup gets no audio, so a role with live.view still sees the call, and it is red.
    expect(decrypted({ ...audioDetailed, mutedTalkgroups: [100] })).toBe(false);
  });

  test('a muted talkgroup removes the call from an audio-only role, as it removes its audio', () => {
    const audioOnly: Role = { name: 'A', permissions: ['audio.listen', 'audio.decrypted'], mutedTalkgroups: [100] };
    const out = filterFrame(audioOnly, 'call', frame(enc(100)));
    expect(out?.slots).toEqual([]);
    expect(out).not.toHaveProperty('encrypted');
  });

  test('talkgroup limits and an `only` selection scope the counts: out-of-scope calls change nothing', () => {
    const limited: Role = { ...audioDetailed, permissions: [...audioDetailed.permissions, 'audio.talkgroups'], talkgroups: [100] };
    const calls = frame(enc(100), enc(200), enc(300, { kind: 3 }));
    expect(filterFrame(limited, 'call', calls)).toMatchObject({ encrypted: 1, decrypted: 1 });
    expect(filterFrame(limited, 'call', frame(enc(200), enc(300, { kind: 4 })))).not.toHaveProperty('encrypted');
    const selection: ReceiveSelection = { kind: 'only', ids: [200] };
    expect(filterFrame(listener, 'call', calls, undefined, selection)).toMatchObject({ encrypted: 1, decrypted: 0 });
    expect(filterFrame(listener, 'call', frame(enc(100)), undefined, selection)).not.toHaveProperty('encrypted');
    expect(filterFrame(audioDetailed, 'call', calls, undefined, selection)?.slots).toEqual([expect.objectContaining({ tg_id: 200 })]);
  });

  test('an unknown call is never announced, a clear call is not counted, and an idle slot is not on the air', () => {
    const unknown = slot(100, { enc: null });
    const clear = slot(100, { enc: false });
    expect(filterFrame(listener, 'call', frame(unknown, clear))).not.toHaveProperty('encrypted');
    expect(filterFrame(listener, 'call', frame(enc(100, { state: 1 }), enc(100, { state: 3 })))).not.toHaveProperty('encrypted');
    expect(filterFrame(listener, 'call', frame(enc(100, { enc: 1 })))).not.toHaveProperty('encrypted');
  });

  test('two simultaneous calls are judged one by one, and the counts add up', () => {
    const out = filterFrame(audioDetailed, 'call', frame(enc(100), enc(200, { slot: 1, decryptable: false }), slot(300, { slot: 2 })));
    expect(out).toMatchObject({ encrypted: 2, decrypted: 1 });
    expect((out?.slots as { tg_id: number; decrypted?: boolean }[]).map((entry) => [entry.tg_id, entry.decrypted])).toEqual([[100, true], [200, false], [300, undefined]]);
  });

  test('new fields are deny-by-default: nothing else the engine adds leaves, and key material never does, for any role', () => {
    const dirty = enc(100, { aes_key: 'ff00', keyid: 'x', key: 'k', keystream: 'z', enc_key: 'k', kid_hex: 'aa', secret: 's', token: 't', rc4_key: 'r', mi: '12345678', extra: 'x' });
    for (const role of [owner, operator, listener, monitor, feed, detailed, audioDetailed, { ...owner, permissions: permissions.filter((item) => item !== 'audio.talkgroups') }]) {
      const text = JSON.stringify(filterFrame({ ...role, talkgroups: role === feed ? [100] : role.talkgroups }, 'call', frame(dirty)));
      expect(text).not.toMatch(/ff00|"keyid"|"key"|keystream|enc_key"|kid_hex|secret|token|rc4|12345678|"extra"|"aes_key"/);
    }
    const out = filterFrame(audioDetailed, 'call', frame(dirty))!;
    expect(Object.keys(out).sort()).toEqual(['decrypted', 'encrypted', 'seq', 'slots', 'type']);
    const [entry] = out.slots as object[];
    expect(Object.keys(entry).filter((name) => !Object.keys(slot(100)).includes(name)).sort()).toEqual(['decrypted', 'enc_alg', 'enc_kid']);
    // Only the fields a clear call would show, plus the marker and the two validated integers.
    expect(Object.keys(entry).every((name) => ['slot', 'state', 'protocol_label', 'tg_id', 'src_id', 'kind', 'tg_text', 'src_text', 'enc',
      'decrypted', 'enc_alg', 'enc_kid'].includes(name))).toBe(true);
  });

  test('the algorithm and key id are whole numbers in range or they are dropped', () => {
    for (const bad of [{ algid: 256 }, { algid: -1 }, { algid: 1.5 }, { algid: '37' }, { kid: 65536 }, { kid: '0xff' }, { kid: -2 }, { kid: Number.NaN }]) {
      const out = filterFrame(detailed, 'call', frame(enc(100, bad)));
      const entry = (out?.slots as Record<string, unknown>[])[0];
      expect(Object.keys(bad)[0] === 'algid' ? entry.enc_alg : entry.enc_kid).toBeUndefined();
    }
    const edge = (filterFrame(detailed, 'call', frame(enc(100, { algid: 255, kid: 65535 })))?.slots as Record<string, unknown>[])[0];
    expect(edge).toMatchObject({ enc_alg: 255, enc_kid: 65535 });
  });

  test('the engine frame is not modified', () => {
    const input = structuredClone(frame(enc(100)));
    filterFrame(audioDetailed, 'call', input);
    expect(input).toEqual(frame(enc(100)));
  });
});
