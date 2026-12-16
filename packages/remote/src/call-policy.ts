// SPDX-License-Identifier: GPL-3.0-or-later
import { hasPermission, talkgroupLimit, type Role } from './permissions';
import type { ReceiveSelection } from './protocol';

export interface CallIdentity {
  tg_id: number;
  kind?: 'group' | 'private' | 'data' | 'other';
  enc: boolean | null;
}

export function callKind(value: unknown): NonNullable<CallIdentity['kind']> {
  switch (value) {
    case 2: case 'group': return 'group';
    case 3: case 'private': return 'private';
    case 4: case 'data': return 'data';
    default: return 'other';
  }
}

export const validTalkgroup = (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= 0xffffff;

/**
 * The role, mute and receive-selection checks: whether a call is inside what this client may be told about at all.
 * It says nothing about encryption. Activity outside this scope must never influence anything the client sees.
 */
export function callScope(role: Role, selection?: ReceiveSelection, audio = false) {
  const limit = talkgroupLimit(role);
  const selected = selection?.kind === 'only' ? new Set(selection.ids) : undefined;
  const muted = audio ? new Set(role.mutedTalkgroups) : undefined;
  return (call: CallIdentity): boolean => {
    const group = call.kind === 'group';
    if (!validTalkgroup(call.tg_id) || (limit && (!group || !limit.has(call.tg_id))) || (group && muted?.has(call.tg_id))) return false;
    return !selected || (group && selected.has(call.tg_id));
  };
}

/** The common role, crypto and receive-selection checks, before bandwidth and wire projection. */
export function callPolicy(role: Role, selection?: ReceiveSelection, audio = false) {
  const inScope = callScope(role, selection, audio);
  const decrypted = hasPermission(role, 'audio.decrypted');
  return (call: CallIdentity): boolean => inScope(call) && call.enc !== null && !(call.enc && !decrypted);
}

/** Whether this role may be told who is talking on an encrypted call (and its algorithm and key id). `audio.decrypted` does not allow it. */
export const revealsEncrypted = (role: Role) => hasPermission(role, 'live.encryption');

/**
 * Whether a call may appear, with its identifiers, in a `call` frame for this role. An encrypted call is shown only to a
 * role with `live.encryption`; `audio.decrypted` lets a role hear it, and nothing more. An unknown one (`enc` null) is never
 * shown. Audio never uses this: it needs `callPolicy`, so `live.encryption` reveals metadata and nothing else.
 */
export function callVisibility(role: Role, selection?: ReceiveSelection, audio = false) {
  const inScope = callScope(role, selection, audio);
  const reveals = revealsEncrypted(role);
  return (call: CallIdentity): boolean => inScope(call) && call.enc !== null && (!call.enc || reveals);
}

/** Keep the request separately, so role expansion can restore eligible requested groups. */
export function effectiveSelection(role: Role, request: ReceiveSelection): ReceiveSelection {
  const metadata = hasPermission(role, 'live.view') || hasPermission(role, 'history.events');
  if (!metadata && !hasPermission(role, 'audio.listen')) return { kind: 'only', ids: [] };
  if (request.kind === 'allAllowed') return request;
  const permitted = callPolicy(role, undefined, !metadata);
  return { kind: 'only', ids: request.ids.filter((tg_id) => permitted({ tg_id, kind: 'group', enc: false })) };
}
