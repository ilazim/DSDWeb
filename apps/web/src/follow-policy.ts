// SPDX-License-Identifier: GPL-3.0-or-later
import type { DecodePolicy } from '@dsdweb/engine';
import type { Policy } from '@dsdweb/trunking';
import { create } from 'zustand';
import { selectedGroup } from './lists-store';
import { groupCsv } from './trunking-lists';

export const policyKey = 'dsdweb.follow-policy';

export interface FollowPolicy { followListed: boolean; skipEncrypted: boolean; muteEncrypted: boolean }
const defaults: FollowPolicy = { followListed: false, skipEncrypted: false, muteEncrypted: true };

export function loadPolicy(): FollowPolicy {
  try {
    const saved: Partial<Record<keyof FollowPolicy, unknown>> | null = JSON.parse(localStorage.getItem(policyKey) ?? 'null');
    return {
      followListed: saved?.followListed === true,
      skipEncrypted: saved?.skipEncrypted === true,
      muteEncrypted: saved?.muteEncrypted !== false,
    };
  } catch { return defaults; }
}

/** Saved in this browser. The decoder reads these once at start, so a change applies on the next start. */
export const usePolicy = create<FollowPolicy>(loadPolicy);

export function setPolicy(change: Partial<FollowPolicy>) {
  usePolicy.setState(change);
  try { localStorage.setItem(policyKey, JSON.stringify(usePolicy.getState())); } catch { /* Storage may be disabled. */ }
}

/** The engine start options for the saved policy and the selected group list. */
export function sessionPolicy(policy: FollowPolicy = usePolicy.getState()): DecodePolicy {
  const group = selectedGroup();
  return {
    ...(policy.followListed && group ? { followListedCsv: groupCsv(group.rows) } : {}),
    skipEncrypted: policy.skipEncrypted,
    muteEncrypted: policy.muteEncrypted,
  };
}

export function lanePolicy(): Pick<Policy, 'list' | 'followListed' | 'skipEncrypted' | 'muteEncrypted'> {
  const group = selectedGroup();
  const { followListed, skipEncrypted, muteEncrypted } = usePolicy.getState();
  return { list: group?.rows ?? [], followListed: Boolean(group && followListed), skipEncrypted, muteEncrypted };
}
