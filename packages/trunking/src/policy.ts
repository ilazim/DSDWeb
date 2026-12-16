// SPDX-License-Identifier: GPL-3.0-or-later
// Talkgroup policy: the selected group list's selectors, priority and dsd-neo modes.

/** One row of the selected group list; the scheduler reads priority and the allow/block mode. */
export interface PolicyEntry {
  /** dsd-neo selector: an exact ID, an inclusive range `1200-1299`, or a digit pattern (`12*`, `1xxx`). */
  selector: string;
  /** 0..100; larger wins. */
  priority: number;
  /** dsd-neo group-list mode: `A` or empty allows, `B`/`DE` blocks. `D` names a radio, not a talkgroup. */
  mode?: string;
  audio?: boolean;
  record?: boolean;
  stream?: boolean;
}

export interface Policy {
  list: readonly PolicyEntry[];
  /** Admit only talkgroups the selected list names. */
  followListed: boolean;
  /** Reject grants known to be encrypted. */
  skipEncrypted: boolean;
  /** Admit encrypted calls but keep them out of local playback. */
  muteEncrypted: boolean;
  /** Talkgroups locked out for this session, besides rows in mode `B`/`DE`. */
  lockout: readonly number[];
  /** Receiver-wide hold; when set, only this talkgroup is admitted. */
  hold: number | null;
  /** Carrier kept after a call ends, before the lane goes idle. */
  hangtimeMs: number;
}

export const defaultPolicy: Policy = {
  list: [],
  followListed: false,
  skipEncrypted: false,
  muteEncrypted: true,
  lockout: [],
  hold: null,
  hangtimeMs: 2_000,
};

/** dsd-neo blocks a talkgroup from a row whose mode is `B` (not tuned) or `DE` (encrypted). */
export function isBlockedMode(mode: string | undefined) {
  return /^(B|DE)$/i.test(mode?.trim() ?? '');
}

/** A learned radio alias (`D`) names a radio; it never decides a talkgroup. */
const isRadioMode = (mode: string | undefined) => /^D$/i.test(mode?.trim() ?? '');

type Rule =
  | { kind: 'exact'; id: number; entry: PolicyEntry; order: number }
  | { kind: 'range'; low: number; high: number; entry: PolicyEntry; order: number }
  | { kind: 'pattern'; pattern: RegExp; literal: number; wildcards: number; length: number; entry: PolicyEntry; order: number };

function compile(entry: PolicyEntry, order: number): Rule | undefined {
  const selector = entry.selector.trim().toLowerCase();
  const range = /^(\d+)-(\d+)$/.exec(selector);
  if (range) {
    const low = Number(range[1]);
    const high = Number(range[2]);
    return low <= high ? { kind: 'range', low, high, entry, order } : undefined;
  }
  if (/^\d+$/.test(selector)) return { kind: 'exact', id: Number(selector), entry, order };
  if (!/^[0-9x*]+$/.test(selector) || !/[*x]/.test(selector)) return undefined;
  let source = '^';
  let literal = 0;
  let wildcards = 0;
  for (const character of selector) {
    if (character === 'x') {
      source += '\\d';
      wildcards++;
    } else if (character === '*') {
      source += '\\d*';
      wildcards++;
    } else {
      source += character;
      literal++;
    }
  }
  return { kind: 'pattern', pattern: new RegExp(`${source}$`), literal, wildcards, length: selector.length, entry, order };
}

/**
 * The row that decides `tg`: an exact row, else the narrowest range, else the most specific pattern, else `*`.
 * Mirrors the decoder's own precedence so native and scheduler policy agree.
 */
export function resolveEntry(list: readonly PolicyEntry[], tg: number): PolicyEntry | undefined {
  const id = String(tg);
  let exact: Rule | undefined;
  let range: Extract<Rule, { kind: 'range' }> | undefined;
  let pattern: Extract<Rule, { kind: 'pattern' }> | undefined;
  for (const [order, entry] of list.entries()) {
    if (isRadioMode(entry.mode)) continue;
    const rule = compile(entry, order);
    if (!rule) continue;
    if (rule.kind === 'exact') {
      if (rule.id === tg && (!exact || rule.order < exact.order)) exact = rule;
    } else if (rule.kind === 'range') {
      if (tg < rule.low || tg > rule.high) continue;
      if (!range || rule.high - rule.low < range.high - range.low) range = rule;
    } else if (rule.pattern.test(id)) {
      const better = !pattern
        || rule.literal > pattern.literal
        || (rule.literal === pattern.literal && rule.wildcards < pattern.wildcards)
        || (rule.literal === pattern.literal && rule.wildcards === pattern.wildcards && rule.length > pattern.length)
        || (rule.literal === pattern.literal && rule.wildcards === pattern.wildcards && rule.length === pattern.length && rule.order < pattern.order);
      if (better) pattern = rule;
    }
  }
  return (exact ?? range ?? pattern)?.entry;
}
