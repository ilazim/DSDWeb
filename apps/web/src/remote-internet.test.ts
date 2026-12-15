// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from 'vitest';
import { inviteLink, internetAvailable, parseJoinLink } from './remote-internet';

const token = 'abcdefghijklmnopqrstuv';

test('an invite link carries the token in the fragment, and only a well-formed token is accepted', () => {
  const link = inviteLink(token, 'https://example.test/app/');
  expect(link).toBe(`https://example.test/app/#join=${token}`);
  expect(new URL(link).search).toBe('');
  expect(parseJoinLink(link)).toBe(token);
  expect(parseJoinLink(`#join=${token}`)).toBe(token);
  expect(parseJoinLink(` ${token} `)).toBe(token);
  expect(parseJoinLink('https://example.test/#join=short')).toBeUndefined();
  expect(parseJoinLink('https://example.test/#join=<script>alert(1)</script>aaaaaaaaaaaa')).toBeUndefined();
  expect(parseJoinLink('')).toBeUndefined();
});

test('internet mode is hidden without a Supabase configuration', () => {
  expect(internetAvailable).toBe(false);
});
