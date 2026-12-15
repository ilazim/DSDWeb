// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from 'vitest';
import { policyArgs } from './policy-args';

it('adds nothing by default', () => {
  expect(policyArgs(undefined, () => { throw new Error('no write'); })).toEqual([]);
  expect(policyArgs({ followListedCsv: ' ', muteEncrypted: true }, () => { throw new Error('no write'); })).toEqual([]);
});

it('writes the group list and enables the allow list and encryption lockout', () => {
  const files = new Map<string, string>();
  const args = policyArgs({ followListedCsv: 'DEC,Mode,Name\n1,A,One\n', skipEncrypted: true },
    (path, bytes) => files.set(path, new TextDecoder().decode(bytes)));
  expect(args).toEqual(['-G', '/work/follow-groups.csv', '-W', '--enc-lockout']);
  expect(files.get('/work/follow-groups.csv')).toBe('DEC,Mode,Name\n1,A,One\n');
});
