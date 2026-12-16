// SPDX-License-Identifier: GPL-3.0-or-later
import { builtinRoles, defaultReceiverId, maxDelaySeconds, parseCustomRole, permissions, roleIdPattern, type CustomRole, type Permission, type ReceiverInfo } from '@dsdweb/remote';
import { useState } from 'react';
import { Head, Outcome, Row, useRunner } from './ui';

export interface RoleEntry { id: string; role: CustomRole }

const parseList = (text: string): number[] => {
  const items = text.split(/[\s,;]+/).filter(Boolean);
  const values = items.map((item) => Number(item));
  if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffffff)) throw new Error('Talkgroups are whole numbers from 0 to 16777215.');
  return [...new Set(values)];
};

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 24);

const describe: Record<Permission, string> = {
  'live.view': 'Live view', 'live.spectrum': 'Spectrum', 'live.encryption': 'Encryption metadata', 'audio.listen': 'Listen', 'audio.talkgroups': 'Audio limited to talkgroups',
  'audio.decrypted': 'Decrypted audio', 'audio.record': 'Record audio', 'history.events': 'Event history', 'history.recordings': 'Recordings',
  'control.tune': 'Tune', 'control.trunking': 'Trunking', 'control.lists': 'Edit lists', 'control.session': 'Decoder session', 'members.manage': 'Manage members',
};

interface Draft { id: string; name: string; permissions: Set<Permission>; talkgroups: string; muted: string; delay: string; receivers?: string[]; fresh: boolean }
const empty = (): Draft => ({ id: '', name: '', permissions: new Set(), talkgroups: '', muted: '', delay: '0', fresh: true });
const fromRole = (id: string, role: { name: string; permissions: readonly string[]; talkgroups?: readonly number[]; mutedTalkgroups?: readonly number[]; delaySeconds?: number; receivers?: readonly string[] }, fresh: boolean): Draft => ({
  id, name: role.name, permissions: new Set(role.permissions as Permission[]), talkgroups: role.talkgroups?.join(', ') ?? '',
  muted: role.mutedTalkgroups?.join(', ') ?? '', delay: String(role.delaySeconds ?? 0),
  receivers: role.receivers?.filter((id) => id !== defaultReceiverId), fresh,
});

/**
 * The owner's custom roles. Built-in roles are read-only templates (Copy makes an editable role from one). The host validates
 * everything again; nothing here grants a permission the owner did not tick.
 */
export function RolesEditor({ roles, receivers, onSave, onDelete }: {
  roles: RoleEntry[];
  receivers: ReceiverInfo[];
  onSave(id: string, role: CustomRole): Promise<void>;
  onDelete(id: string): Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft>();
  const runner = useRunner();

  const save = (current: Draft) => runner.run(async () => {
    const delay = Number(current.delay);
    if (!Number.isInteger(delay) || delay < 0 || delay > maxDelaySeconds) throw new Error(`Listener delay is 0 to ${maxDelaySeconds} seconds.`);
    const talkgroups = parseList(current.talkgroups);
    const muted = parseList(current.muted);
    const id = current.id.trim();
    const value = {
      name: current.name.trim(), permissions: permissions.filter((permission) => current.permissions.has(permission)),
      ...(talkgroups.length ? { talkgroups } : current.permissions.has('audio.talkgroups') ? { talkgroups: [] } : {}),
      ...(muted.length ? { mutedTalkgroups: muted } : {}), ...(delay ? { delaySeconds: delay } : {}),
      ...(current.receivers === undefined ? {} : { receivers: current.receivers }),
    };
    if (current.fresh && roles.some((entry) => entry.id === id)) throw new Error('A role with that id exists.');
    const parsed = (() => { try { return parseCustomRole(id, value); } catch (error) { throw new Error(error instanceof Error ? error.message : 'Invalid role.'); } })();
    await onSave(id, parsed);
    setDraft(undefined);
  }, 'Role saved.');

  const toggle = (permission: Permission, on: boolean) => setDraft((old) => {
    if (!old) return old;
    const next = new Set(old.permissions);
    if (on) next.add(permission); else next.delete(permission);
    return { ...old, permissions: next };
  });

  return <>
    <Head title="Roles" id="roles-title">{roles.length + Object.keys(builtinRoles).length}</Head>
    <table className="grid" aria-label="Roles">
      <thead><tr><th>Role</th><th>Permissions</th><th>Delay</th><th /></tr></thead>
      <tbody>
        {(Object.keys(builtinRoles) as (keyof typeof builtinRoles)[]).map((id) => <tr key={id}>
          <td>{builtinRoles[id].name} <span className="muted">built-in</span></td>
          <td className="wrap muted">{builtinRoles[id].permissions.length} permissions</td><td className="muted">—</td>
          <td><button type="button" className="btn small" aria-label={`Copy ${builtinRoles[id].name}`}
            onClick={() => setDraft(fromRole(`${id}-copy`, { ...builtinRoles[id], name: `${builtinRoles[id].name} copy` }, true))}>Copy</button></td>
        </tr>)}
        {roles.map(({ id, role }) => <tr key={id}>
          <td className="wrap">{role.name} <span className="muted">{id}</span></td>
          <td className="wrap muted">{role.permissions.length} permissions{role.permissions.includes('audio.decrypted') && <span className="warn"> · decrypted audio</span>}</td>
          <td className="muted">{role.delaySeconds ? `${role.delaySeconds} s` : '—'}</td>
          <td>
            <button type="button" className="btn small" aria-label={`Edit ${role.name}`} onClick={() => setDraft(fromRole(id, role, false))}>Edit</button>{' '}
            <button type="button" className="btn small" aria-label={`Delete ${role.name}`}
              onClick={() => void runner.run(() => onDelete(id), 'Role deleted.')}>Delete</button>
          </td>
        </tr>)}
      </tbody>
    </table>
    {!draft && <div className="btns single"><button type="button" className="btn" onClick={() => setDraft(empty())}>New role</button></div>}
    {draft && <form aria-label="Role editor" onSubmit={(event) => { event.preventDefault(); void save(draft); }}>
      <Row label="Name"><input type="text" aria-label="Role name" value={draft.name} maxLength={64}
        onChange={(event) => { const name = event.target.value; setDraft({ ...draft, name, ...(draft.fresh && (!draft.id || draft.id === slug(draft.name) || draft.id.endsWith('-copy')) ? { id: slug(name) } : {}) }); }} /></Row>
      <Row label="Id"><input type="text" aria-label="Role id" value={draft.id} maxLength={32} disabled={!draft.fresh} spellCheck={false}
        onChange={(event) => setDraft({ ...draft, id: event.target.value })} /></Row>
      {draft.fresh && draft.id && !roleIdPattern.test(draft.id) && <p className="note">An id is lowercase letters, digits, - and _, starting with a letter.</p>}
      <fieldset className="perms"><legend className="note">Permissions</legend>
        {permissions.map((permission) => <label key={permission} className="check">
          <input type="checkbox" aria-label={describe[permission]} checked={draft.permissions.has(permission)} onChange={(event) => toggle(permission, event.target.checked)} /> {describe[permission]}
        </label>)}
      </fieldset>
      {draft.permissions.has('audio.decrypted') && <p className="alert" role="note">Decrypted audio plays calls that are encrypted on air, decoded with this receiver's keys. Who may hear them is your responsibility, and laws differ by country. It does not show who is talking: without Encryption metadata the role sees only that an encrypted call is in progress and whether a key is applied. A green "Decrypted" flag means a key is applied to the call, not that the audio is intelligible: a wrong key plays as noise.</p>}
      {draft.permissions.has('live.encryption') && <p className="alert" role="note">Encryption metadata reveals who is talking on encrypted calls (talkgroup, radio ID and names, slot) plus the algorithm and key ID. Without it a role only sees that an encrypted call is in progress. It does not allow listening, which needs Decrypted audio. Who may see this is your responsibility. A green "Decrypted" flag means a key is applied, not that the audio is intelligible.</p>}
      <Row label="Talkgroups"><input type="text" aria-label="Role talkgroups" value={draft.talkgroups} placeholder="e.g. 100, 200 (needed with audio limited to talkgroups)"
        onChange={(event) => setDraft({ ...draft, talkgroups: event.target.value })} /></Row>
      <Row label="Muted"><input type="text" aria-label="Role muted talkgroups" value={draft.muted} placeholder="never heard, still listed"
        onChange={(event) => setDraft({ ...draft, muted: event.target.value })} /></Row>
      <Row label="Delay (s)"><input type="number" aria-label="Listener delay" min={0} max={maxDelaySeconds} value={draft.delay}
        onChange={(event) => setDraft({ ...draft, delay: event.target.value })} /></Row>
      {draft.permissions.has('control.session') && <fieldset className="perms">
        <legend className="note">Allowed receivers</legend>
        <label className="check"><input type="checkbox" checked={draft.receivers !== undefined}
          onChange={(event) => setDraft({ ...draft, receivers: event.target.checked ? [] : undefined })} /> Restrict receiver selection</label>
        <p className="note">Everyone starts on the main receiver. With no restriction, this role can choose any receiver.</p>
        {draft.receivers !== undefined && <ReceiverChoices receivers={receivers} selected={draft.receivers}
          onChange={(next) => setDraft({ ...draft, receivers: next })} />}
      </fieldset>}
      <div className="btns">
        <button className="btn go" type="submit" disabled={runner.busy || !draft.name.trim() || !roleIdPattern.test(draft.id)}>Save role</button>
        <button className="btn" type="button" onClick={() => setDraft(undefined)}>Cancel</button>
      </div>
    </form>}
    <Outcome message={runner.message} error={runner.error} />
  </>;
}

function ReceiverChoices({ receivers, selected, onChange }: { receivers: ReceiverInfo[]; selected: string[]; onChange(ids: string[]): void }) {
  const choices = [
    ...receivers.filter(({ id }) => id !== defaultReceiverId),
    ...selected.filter((id) => !receivers.some((receiver) => receiver.id === id)).map((id) => ({ id, name: 'Unavailable receiver' })),
  ];
  return <>{choices.map(({ id, name }) => <label key={id} className="check">
    <input type="checkbox" checked={selected.includes(id)}
      onChange={(event) => onChange(event.target.checked ? [...selected, id] : selected.filter((value) => value !== id))} />
    {name} <span className="muted">({id})</span>
  </label>)}</>;
}

/** The ids and names a role selector offers: the built-in roles, then the owner's custom ones. */
export function roleOptions(custom: RoleEntry[]): { id: string; name: string }[] {
  return [
    ...(Object.keys(builtinRoles) as (keyof typeof builtinRoles)[]).map((id) => ({ id: id as string, name: builtinRoles[id].name })),
    ...custom.map(({ id, role }) => ({ id, name: role.name })),
  ];
}
